import { createHash } from 'node:crypto';
import {
  enumerateRecurringDates,
  isRecurringChecked,
  parseDateComponents,
  resolveRecurrenceSpec,
  type WeekdayCode,
} from './eventParser.js';
import { logger } from '../utils/logger.js';
import type { ColumnMapping } from '../types/index.js';

export interface RecurringExpansionState {
  signature: string;
  generatedRows: Record<string, string>; // YYYY-MM-DD -> Smartsheet rowId
}

export interface RecurringExpansionDeps {
  addSheetRows?: (userId: string, sheetId: string, rowsToAdd: any[]) => Promise<any[]>;
  deleteSheetRows?: (userId: string, sheetId: string, rowIds: string[]) => Promise<void>;
}

export interface RecurringExpansionResult {
  isExpandedTemplate: boolean;
  createdRows: any[];
  deletedRowIds: string[];
  nextExpansionState: RecurringExpansionState | null;
  scopeWarning?: string;
}

const FORMULA_ERROR_RE = /^#(UNPARSEABLE|REF|DIVIDE|INVALID|CIRCULAR|BLOCKED)/i;

function getCellText(cell: any): string {
  if (!cell) return '';
  return String(cell.value ?? cell.displayValue ?? '').trim();
}

function sanitizeObjectValue(obj: any): any {
  if (!obj || typeof obj !== 'object' || typeof obj.objectType !== 'string') return undefined;
  if (obj.objectType === 'CONTACT') {
    const clean: any = { objectType: 'CONTACT' };
    if (obj.email) clean.email = obj.email;
    if (obj.name) clean.name = obj.name;
    return clean;
  }
  if (obj.objectType === 'MULTI_CONTACT' && Array.isArray(obj.values)) {
    return {
      objectType: 'MULTI_CONTACT',
      values: obj.values.map((v: any) => sanitizeObjectValue(v)).filter(Boolean),
    };
  }
  return obj;
}

export function buildOccurrenceCells(
  row: any,
  mapping: ColumnMapping,
  occurrenceDate: string
): Array<{ columnId: number; value?: any; objectValue?: any; format?: string }> {
  const excludedIds = new Set(
    [mapping.endDate, mapping.recurring, mapping.recurringOccurrence].filter(Boolean) as string[]
  );

  const cellsPayload: Array<{ columnId: number; value?: any; objectValue?: any; format?: string }> = [];

  for (const [colId, cell] of Object.entries<any>(row.cells || {})) {
    if (excludedIds.has(colId)) continue;
    if (cell?.isSystem || cell?.hasFormula || cell?.columnType === 'PREDECESSOR') continue;

    const numColId = Number(colId);
    if (!Number.isSafeInteger(numColId) || numColId <= 0) continue;

    const formatProp = typeof cell?.format === 'string' && cell.format ? { format: cell.format } : {};

    if (colId === mapping.startDate) {
      cellsPayload.push({ columnId: numColId, value: occurrenceDate, ...formatProp });
      continue;
    }

    // Only complex Smartsheet objects (objectType present, e.g. MULTI_PICKLIST, CONTACT, MULTI_CONTACT) use objectValue.
    // Primitive objectValue entries (strings, booleans, numbers) returned by Smartsheet level=2 must be sent via `value`.
    const structuredObj = sanitizeObjectValue(cell?.objectValue);
    if (structuredObj && !['DATE', 'DATETIME', 'ABSTRACT_DATETIME'].includes(structuredObj.objectType)) {
      cellsPayload.push({ columnId: numColId, objectValue: structuredObj, ...formatProp });
      continue;
    }

    const rawVal = cell?.value !== undefined && cell?.value !== null && cell?.value !== ''
      ? cell.value
      : typeof cell?.objectValue === 'string' || typeof cell?.objectValue === 'number' || typeof cell?.objectValue === 'boolean'
        ? cell.objectValue
        : undefined;

    if (rawVal !== undefined) {
      if (typeof rawVal === 'string' && FORMULA_ERROR_RE.test(rawVal)) continue;
      cellsPayload.push({ columnId: numColId, value: rawVal, ...formatProp });
      continue;
    }

    if (
      cell?.displayValue !== undefined &&
      cell.displayValue !== '' &&
      cell.columnType !== 'CONTACT_LIST' &&
      cell.columnType !== 'MULTI_CONTACT_LIST'
    ) {
      if (typeof cell.displayValue === 'string' && FORMULA_ERROR_RE.test(cell.displayValue)) continue;
      cellsPayload.push({ columnId: numColId, value: cell.displayValue, ...formatProp });
    }
  }

  return cellsPayload;
}

export function computeExpansionSignature(
  row: any,
  mapping: ColumnMapping,
  startDateOnly: string,
  endDateOnly: string,
  byDays: WeekdayCode[]
): string {
  const excludedIds = new Set(
    [mapping.endDate, mapping.recurring, mapping.recurringOccurrence].filter(Boolean) as string[]
  );

  const copiedCells = Object.entries<any>(row.cells || {})
    .filter(([colId, cell]) => !excludedIds.has(colId) && !cell?.isSystem && !cell?.hasFormula)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([colId, cell]) => [
      colId,
      cell?.value ?? null,
      cell?.displayValue ?? null,
      cell?.objectValue ?? null,
      cell?.format ?? null,
    ]);

  return createHash('sha256')
    .update(JSON.stringify([startDateOnly, endDateOnly, byDays, copiedCells]))
    .digest('hex');
}

function normalizeDateOnlyFromCell(cell: any): string | null {
  const raw = getCellText(cell);
  if (!raw) return null;
  const comp = parseDateComponents(raw);
  if (!comp) return null;
  return `${String(comp.year).padStart(4, '0')}-${String(comp.month).padStart(2, '0')}-${String(comp.day).padStart(2, '0')}`;
}

export async function reconcileRecurringRowExpansion(
  userId: string,
  sheetId: string,
  row: any,
  mapping: ColumnMapping,
  record: any,
  existingRows: any[],
  deps: RecurringExpansionDeps
): Promise<RecurringExpansionResult> {
  const noop: RecurringExpansionResult = {
    isExpandedTemplate: false,
    createdRows: [],
    deletedRowIds: [],
    nextExpansionState: null,
  };

  if (!mapping.recurring?.trim() || !mapping.recurringOccurrence?.trim() || !mapping.endDate?.trim()) {
    return noop;
  }

  const prev = record?.recurringExpansion as RecurringExpansionState | undefined;
  const startDateOnly = normalizeDateOnlyFromCell(row.cells?.[mapping.startDate!]);
  const rec = startDateOnly
    ? resolveRecurrenceSpec(row, mapping, startDateOnly)
    : { active: false, hasOccurrence: false };

  // If recurring was turned off or end date cleared, clean up any previously generated child rows
  if (!rec.active) {
    if (prev?.generatedRows) {
      const existingIdSet = new Set(existingRows.map((r) => String(r.id)));
      const toDelete = Object.values(prev.generatedRows).filter(
        (id) => !existingRows.length || existingIdSet.has(id)
      );
      if (toDelete.length > 0 && deps.deleteSheetRows) {
        try {
          await deps.deleteSheetRows(userId, sheetId, toDelete);
        } catch (err: any) {
          logger.warn(`Could not remove obsolete recurring Smartsheet rows for parent ${row.id}: ${err.message}`);
        }
      }
      return {
        isExpandedTemplate: false,
        createdRows: [],
        deletedRowIds: toDelete,
        nextExpansionState: null,
      };
    }
    return noop;
  }

  // Require Smartsheet write support to expand into Smartsheet rows; otherwise fall back to GCal RRULE
  if (typeof deps.addSheetRows !== 'function') {
    return noop;
  }

  const targetDates = enumerateRecurringDates(startDateOnly!, rec.endDateOnly!, rec.byDays!);
  const signature = computeExpansionSignature(row, mapping, startDateOnly!, rec.endDateOnly!, rec.byDays!);

  if (prev?.signature === signature) {
    return {
      isExpandedTemplate: true,
      createdRows: [],
      deletedRowIds: [],
      nextExpansionState: prev,
    };
  }

  const existingById = new Map(existingRows.map((r) => [String(r.id), r]));
  const prevGeneratedIds = new Set(Object.values(prev?.generatedRows || {}));
  const toDelete = Array.from(prevGeneratedIds).filter((id) =>
    existingRows.length ? existingById.has(id) : true
  );

  // Adopt any pre-existing non-recurring row with matching title + date + startTime so we never duplicate
  const parentTitle = mapping.title ? getCellText(row.cells?.[mapping.title]) : '';
  const parentStartTime = mapping.startTime ? getCellText(row.cells?.[mapping.startTime]) : '';
  const adoptedMap: Record<string, string> = {};
  const datesToInsert: string[] = [];

  for (const dateOnly of targetDates) {
    const match = existingRows.find((candidate) => {
      const cid = String(candidate.id);
      if (cid === String(row.id) || prevGeneratedIds.has(cid)) return false;
      if (isRecurringChecked(candidate.cells?.[mapping.recurring!])) return false;
      const cTitle = mapping.title ? getCellText(candidate.cells?.[mapping.title]) : '';
      const cDate = normalizeDateOnlyFromCell(candidate.cells?.[mapping.startDate!]);
      const cTime = mapping.startTime ? getCellText(candidate.cells?.[mapping.startTime]) : '';
      return cTitle === parentTitle && cDate === dateOnly && (!mapping.startTime || cTime === parentStartTime);
    });

    if (match) {
      adoptedMap[dateOnly] = String(match.id);
    } else {
      datesToInsert.push(dateOnly);
    }
  }

  const siblingId = Number.isSafeInteger(Number(row.id)) ? Number(row.id) : row.id;
  const payloads = datesToInsert.map((dateOnly) => ({
    siblingId,
    above: false,
    cells: buildOccurrenceCells(row, mapping, dateOnly),
  }));

  try {
    if (toDelete.length > 0 && deps.deleteSheetRows) {
      await deps.deleteSheetRows(userId, sheetId, toDelete);
    }

    const createdRows = payloads.length > 0
      ? await deps.addSheetRows(userId, sheetId, payloads)
      : [];

    const nextGeneratedRows: Record<string, string> = { ...adoptedMap };
    datesToInsert.forEach((dateOnly, idx) => {
      const created = createdRows[idx];
      if (created?.id) {
        nextGeneratedRows[dateOnly] = String(created.id);
      }
    });

    logger.info(
      `Expanded recurring row ${row.id} ("${parentTitle}") in Smartsheet: +${createdRows.length} rows, -${toDelete.length} obsolete rows`
    );

    return {
      isExpandedTemplate: true,
      createdRows,
      deletedRowIds: toDelete,
      nextExpansionState: { signature, generatedRows: nextGeneratedRows },
    };
  } catch (err: any) {
    const status = err.response?.status || err.statusCode;
    const apiMsg = err.response?.data?.message || err.message;
    if (status === 401 || status === 403 || /scope|permission|authorized/i.test(String(apiMsg))) {
      const warning =
        'Smartsheet write permission (WRITE_SHEETS) required to add recurring rows to Smartsheet. Please disconnect and reconnect Smartsheet in Step 1.';
      logger.warn(`${warning} (${apiMsg})`);
      return {
        isExpandedTemplate: false,
        createdRows: [],
        deletedRowIds: [],
        nextExpansionState: prev ?? null,
        scopeWarning: warning,
      };
    }
    throw err;
  }
}
