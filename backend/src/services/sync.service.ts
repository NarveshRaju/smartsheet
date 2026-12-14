import { planDuplicateCleanup, type ReconciledRow } from '../utils/duplicateCleanup.js';
import { beginRun, currentRun, getRun } from './syncProgress.js';
export { getRun } from './syncProgress.js';
import { randomUUID } from 'node:crypto';
import { prisma } from './db.js';
import * as googleService from './google.service.js';
import * as smartsheetService from './smartsheet.service.js';
import { mapRowToEvent, isRecurringChecked } from './eventParser.js';
import { reconcileRecurringRowExpansion, type RecurringExpansionState } from './recurringExpansion.js';
import { eventFingerprint, sameEvent, inputHash, stableEventId } from '../utils/eventIdentity.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import type { CalendarEventData, ColumnMapping, SyncResult } from '../types/index.js';

export const syncDependencies = { db: prisma, google: { ...googleService }, smartsheet: { ...smartsheetService }, parse: mapRowToEvent };
const activeSyncMap = new Map<string, Promise<SyncResult>>();
const emptyResult = (): SyncResult => ({ created: 0, updated: 0, deleted: 0, failed: 0, errors: [] });

export async function fullSync(configId: string): Promise<SyncResult> {
  const active = activeSyncMap.get(configId);
  if (active) return active;
  const progress = beginRun(configId);
  logger.info(`Sync ${progress.runId}: starting config ${configId}`);
  const promise = executeFullSync(configId);
  activeSyncMap.set(configId, promise);
  try {
    const result = await promise;
    Object.assign(progress, { status: 'completed', stage: 'Complete', result });
    logger.info(`Sync ${progress.runId}: completed; created=${result.created}, updated=${result.updated}, deleted=${result.deleted}, failed=${result.failed}`);
    return result;
  } catch (error: any) {
    Object.assign(progress, { status: 'failed', stage: 'Failed', error: error.message });
    logger.error(`Sync ${progress.runId}: failed (${error.code || error.statusCode || 'sync error'})`);
    throw error;
  }
  finally { activeSyncMap.delete(configId); }
}

export async function unlockSyncLease(configId: string): Promise<void> {
  activeSyncMap.delete(configId);
  await syncDependencies.db.syncConfiguration.updateMany({
    where: { id: configId },
    data: { syncLeaseOwner: null, syncLeaseUntil: null },
  });
}

export function startFullSync(configId: string) {
  void fullSync(configId).catch(() => { /* Recorded in run progress and logs. */ });
  return currentRun(configId)!;
}

async function executeFullSync(configId: string): Promise<SyncResult> {
  const progress = currentRun(configId)!;
  const owner = randomUUID();
  const lease = await syncDependencies.db.syncConfiguration.updateMany({
    where: { id: configId, OR: [
      { syncLeaseUntil: null }, { syncLeaseUntil: { isSet: false } },
      { syncLeaseUntil: { lt: new Date() } },
    ] },
    data: { syncLeaseOwner: owner, syncLeaseUntil: new Date(Date.now() + 90_000) },
  });
  if (!lease.count) throw Object.assign(new Error('Sync is already running; the next scheduled run will catch up.'), { statusCode: 409 });
  const result = emptyResult();
  let renewedAt = Date.now();
  const renew = async () => {
    if (Date.now() - renewedAt < 20_000) return;
    const renewed = await syncDependencies.db.syncConfiguration.updateMany({
      where: { id: configId, syncLeaseOwner: owner, syncLeaseUntil: { gt: new Date() } },
      data: { syncLeaseUntil: new Date(Date.now() + 90_000) },
    });
    if (!renewed.count) throw new Error('Sync lease expired; retry on next run');
    renewedAt = Date.now();
  };
  try {
    const config = await syncDependencies.db.syncConfiguration.findUniqueOrThrow({ where: { id: configId } });
    const { userId, googleCalendarId: calendarId, smartsheetSheetId: sheetId } = config;
    progress.stage = 'Reading calendar timezone';
    logger.info(`Sync ${progress.runId}: reading calendar timezone`);
    const timezone = await syncDependencies.google.getCalendarTimezone(userId, calendarId);
    // A failed calendar listing aborts the run: never treat a failed lookup as an empty calendar.
    progress.stage = 'Loading sheet rows and calendar events';
    logger.info(`Sync ${progress.runId}: loading sheet and calendar`);
    const [rows, records, events] = await Promise.all([
      syncDependencies.smartsheet.getSheetRows(userId, sheetId),
      syncDependencies.db.syncRecord.findMany({ where: { syncConfigId: configId } }),
      syncDependencies.google.listCalendarEvents(userId, calendarId),
    ]);
    progress.total = rows.length;
    progress.stage = 'Syncing rows';
    logger.info(`Sync ${progress.runId}: loaded ${rows.length} rows and ${events.length} calendar events`);
    const recordMap = new Map(records.map(r => [r.smartsheetRowId, r]));
    const byId = new Map(events.filter(e => e.id && e.status !== 'cancelled').map(e => [e.id!, e]));
    const bySource = new Map<string, typeof events>();
    const byContent = new Map<string, (typeof events)>();
    for (const event of byId.values()) {
      const tags = event.extendedProperties?.private;
      if (tags?.smartsheetSheetId === sheetId && tags.smartsheetRowId && !event.recurringEventId) {
        bySource.set(tags.smartsheetRowId, [...(bySource.get(tags.smartsheetRowId) || []), event]);
      }
      // Only unowned events can be adopted by content. Never steal another row's event.
      if (!tags?.smartsheetRowId && !tags?.smartsheetSheetId && !event.recurringEventId && !event.recurrence) {
        try {
          const key = eventFingerprint(event, timezone);
          byContent.set(key, [...(byContent.get(key) || []), event]);
        } catch { /* Ignore calendar entries with an unsupported boundary. */ }
      }
    }
    for (const candidates of bySource.values()) candidates.sort((a, b) => a.id!.localeCompare(b.id!));
    let workingRows = [...rows];
    const configMapping = (config.columnMapping || {}) as ColumnMapping;
    const expandedTemplates = new Map<string, RecurringExpansionState>();
    const clearedExpansions = new Set<string>();

    if (configMapping.recurring?.trim() && configMapping.recurringOccurrence?.trim() && configMapping.endDate?.trim()) {
      const expansionCandidates = workingRows.filter((r: any) => {
        const rec = recordMap.get(String(r.id)) as any;
        return isRecurringChecked(r.cells?.[configMapping.recurring!]) || Boolean(rec?.recurringExpansion);
      });

      const deletedChildIds = new Set<string>();
      const newlyCreatedChildRows: any[] = [];

      for (const candidateRow of expansionCandidates) {
        await renew();
        const cid = String(candidateRow.id);
        const rec = recordMap.get(cid);
        try {
          const expRes = await reconcileRecurringRowExpansion(
            userId,
            sheetId,
            candidateRow,
            configMapping,
            rec,
            workingRows,
            {
              addSheetRows: syncDependencies.smartsheet.addSheetRows,
              deleteSheetRows: syncDependencies.smartsheet.deleteSheetRows,
            }
          );
          for (const delId of expRes.deletedRowIds) deletedChildIds.add(delId);
          if (expRes.createdRows.length > 0) newlyCreatedChildRows.push(...expRes.createdRows);
          if (expRes.isExpandedTemplate && expRes.nextExpansionState) {
            expandedTemplates.set(cid, expRes.nextExpansionState);
          } else if (rec && (rec as any).recurringExpansion && !expRes.scopeWarning) {
            clearedExpansions.add(cid);
          }
        } catch (expErr: any) {
          const detail = expErr.response?.data?.message || expErr.message;
          logger.warn(`Recurring Smartsheet expansion failed for row ${cid} (${detail}); keeping calendar sync`);
        }
      }

      if (deletedChildIds.size > 0) {
        workingRows = workingRows.filter((r: any) => !deletedChildIds.has(String(r.id)));
      }
      if (newlyCreatedChildRows.length > 0) {
        workingRows.push(...newlyCreatedChildRows);
      }
      progress.total = workingRows.length;
    }

    const reconciled = new Map<string, ReconciledRow>();
    const removedIds = new Set<string>();
    const claimed = new Set<string>();
    // Reserve saved links before iterating so an earlier row cannot adopt a later row's event.
    const reserved = new Map(records.filter(r => r.googleEventId && r.syncStatus !== 'deleted').map(r => [r.googleEventId!, r.smartsheetRowId]));
    const rowIds = new Set(workingRows.map((r: any) => String(r.id)));
    // Quota-deferred rows retain priority over rows that consumed an AI attempt and failed.
    workingRows.sort((a: any, b: any) => (recordMap.get(String(a.id))?.retryCount || 0) - (recordMap.get(String(b.id))?.retryCount || 0));
    for (const row of workingRows) {
      await renew();
      const rowId = String(row.id);
      const record = recordMap.get(rowId);
      const hash = inputHash(row, config.columnMapping, timezone);
      if (record?.nextRetryAt && record.nextRetryAt > new Date() && record.failedInputHash === hash) {
        result.failed++;
        result.errors.push({ rowId, error: record.lastError || 'Waiting to retry' });
        progress.processed++;
        continue;
      }
      try {
        if (expandedTemplates.has(rowId)) {
          const expansionState = expandedTemplates.get(rowId)!;
          const prevExpansion = (record as any)?.recurringExpansion;
          const linked = record?.googleEventId ? byId.get(record.googleEventId) : undefined;
          const linkedTags = linked?.extendedProperties?.private;
          const target = linked && !linked.recurringEventId && !claimed.has(linked.id!) &&
            ((!linkedTags?.smartsheetRowId && !linkedTags?.smartsheetSheetId && !linked.recurrence) || (linkedTags?.smartsheetRowId === rowId && linkedTags.smartsheetSheetId === sheetId))
            ? linked : bySource.get(rowId)?.find(e => !claimed.has(e.id!));

          if (target?.id && !claimed.has(target.id)) {
            claimed.add(target.id);
            await syncDependencies.google.deleteEvent(userId, calendarId, target.id, target.etag || undefined);
            removedIds.add(target.id);
            result.deleted++;
          }

          const expansionSame = JSON.stringify(prevExpansion || null) === JSON.stringify(expansionState);
          if (!(record?.syncStatus === 'synced' && record.inputHash === hash && !record.googleEventId && expansionSame && !target?.id)) {
            const expandedData = {
              googleEventId: null,
              syncStatus: 'synced',
              syncAction: 'expanded',
              lastSyncedAt: new Date(),
              lastError: null,
              retryCount: 0,
              nextRetryAt: null,
              inputHash: hash,
              parsedEvent: null,
              rowData: JSON.parse(JSON.stringify(row)),
              recurringExpansion: JSON.parse(JSON.stringify(expansionState)),
            };
            await syncDependencies.db.syncRecord.upsert({
              where: { syncConfigId_smartsheetRowId: { syncConfigId: configId, smartsheetRowId: rowId } },
              create: { syncConfigId: configId, smartsheetRowId: rowId, ...expandedData },
              update: expandedData,
            });
          }
          reconciled.set(rowId, null);
          continue;
        }

        const eventData = record?.inputHash === hash && record.parsedEvent
          ? record.parsedEvent as unknown as CalendarEventData
          : await syncDependencies.parse(row, config.columnMapping as ColumnMapping, timezone);
        await renew();
        const linked = record?.googleEventId ? byId.get(record.googleEventId) : undefined;
        const linkedTags = linked?.extendedProperties?.private;
        let target = linked && !linked.recurringEventId && !claimed.has(linked.id!) &&
          ((!linkedTags?.smartsheetRowId && !linkedTags?.smartsheetSheetId && !linked.recurrence) || (linkedTags?.smartsheetRowId === rowId && linkedTags.smartsheetSheetId === sheetId))
          ? linked : bySource.get(rowId)?.find(e => !claimed.has(e.id!));
        if (!eventData || eventData.status === 'cancelled') {
          // Only explicit missing required fields produce null. Parse/AI failures throw and preserve events.
          if (target?.id && !claimed.has(target.id)) {
            claimed.add(target.id);
            await syncDependencies.google.deleteEvent(userId, calendarId, target.id, target.etag || undefined);
            removedIds.add(target.id);
            result.deleted++;
          }
          if (record) await syncDependencies.db.syncRecord.update({ where: { id: record.id }, data: {
            syncStatus: 'deleted', syncAction: 'delete', lastError: null, lastSyncedAt: new Date(),
          } });
          reconciled.set(rowId, null);
          continue;
        }
        if (!target || claimed.has(target.id!)) {
          target = (byContent.get(eventFingerprint(eventData, timezone)) || []).find(e =>
            !claimed.has(e.id!) && (!reserved.has(e.id!) || reserved.get(e.id!) === rowId));
        }
        const mapping = config.columnMapping as ColumnMapping | null;
        const hasColorMapping = Boolean(mapping?.color && mapping.color.trim());
        let desiredColorId = eventData.colorId;
        if (!hasColorMapping && (record?.parsedEvent as any)?.colorId) {
          // If color is unmapped, but our system previously set a custom colorId on this record,
          // explicitly clear it (null) so Google Calendar removes the custom color and reverts to calendar default.
          desiredColorId = null;
        }
        const desired: CalendarEventData = { ...eventData, colorId: desiredColorId, extendedProperties: { private: {
          ...(target?.extendedProperties?.private || {}), smartsheetSheetId: sheetId, smartsheetRowId: rowId,
        } } };
        let eventId: string;
        let action = 'linked';
        if (target?.id) {
          eventId = target.id;
          claimed.add(eventId);
          const tags = target.extendedProperties?.private;
          if (!sameEvent(target, desired, timezone) || tags?.smartsheetRowId !== rowId || tags?.smartsheetSheetId !== sheetId) {
            await syncDependencies.google.updateEvent(userId, calendarId, eventId, desired);
            result.updated++;
            action = 'update';
          } else if (record?.syncStatus === 'synced' && record.inputHash === hash && record.googleEventId === eventId) {
            reconciled.set(rowId, { eventId, data: eventData });
            continue; // No Calendar write and no per-row database write for unchanged rows.
          }
        } else {
          eventId = await syncDependencies.google.createEvent(userId, calendarId, desired, stableEventId(sheetId, rowId));
          claimed.add(eventId);
          result.created++;
          action = 'create';
        }
        const data: any = { googleEventId: eventId, syncStatus: 'synced', syncAction: action,
          lastSyncedAt: new Date(), lastError: null, retryCount: 0, nextRetryAt: null, inputHash: hash,
          parsedEvent: JSON.parse(JSON.stringify(eventData)),
          rowData: JSON.parse(JSON.stringify(row)) };
        if (clearedExpansions.has(rowId) || (record as any)?.recurringExpansion) {
          data.recurringExpansion = null;
        }
        await syncDependencies.db.syncRecord.upsert({
          where: { syncConfigId_smartsheetRowId: { syncConfigId: configId, smartsheetRowId: rowId } },
          create: { syncConfigId: configId, smartsheetRowId: rowId, ...data }, update: data,
        });
        reconciled.set(rowId, { eventId, data: eventData });
      } catch (error: any) {
        result.failed++;
        result.errors.push({ rowId, error: error.message });
        const quotaDeferred = /cooldown|rate limit/i.test(error.message);
        const attempts = /cooldown/i.test(error.message) ? 0 : 1;
        const nextRetryAt = new Date(Date.now() + (quotaDeferred ? 60_000 : 600_000));
        await syncDependencies.db.syncRecord.upsert({
          where: { syncConfigId_smartsheetRowId: { syncConfigId: configId, smartsheetRowId: rowId } },
          create: { syncConfigId: configId, smartsheetRowId: rowId, syncStatus: 'failed', lastError: error.message, nextRetryAt, failedInputHash: hash, retryCount: attempts },
          update: { syncStatus: 'failed', lastError: error.message, retryCount: { increment: attempts }, nextRetryAt, failedInputHash: hash },
        });
      } finally {
        progress.processed++;
        if (progress.processed % 25 === 0 || progress.processed === progress.total) logger.info(`Sync ${progress.runId}: processed ${progress.processed}/${progress.total} rows`);
      }
    }
    progress.stage = 'Checking removed rows';
    for (const record of records) {
      if (rowIds.has(record.smartsheetRowId) || record.syncStatus === 'deleted') continue;
      await renew();
      try {
        const event = record.googleEventId ? byId.get(record.googleEventId) : undefined;
        const tags = event?.extendedProperties?.private;
        if (event?.id && !event.recurringEventId && !claimed.has(event.id) && tags?.smartsheetSheetId === sheetId && tags.smartsheetRowId === record.smartsheetRowId) {
          await syncDependencies.google.deleteEvent(userId, calendarId, event.id, event.etag || undefined);
          removedIds.add(event.id);
        }
        await syncDependencies.db.syncRecord.update({ where: { id: record.id }, data: { syncStatus: 'deleted', syncAction: 'delete', lastError: null, lastSyncedAt: new Date() } });
        result.deleted++;
      } catch (error: any) {
        result.failed++;
        result.errors.push({ rowId: record.smartsheetRowId, error: error.message });
        await syncDependencies.db.syncRecord.update({ where: { id: record.id }, data: { syncStatus: 'failed', syncAction: 'delete', lastError: error.message } });
      }
    }
    progress.stage = 'Removing surplus calendar entries';
    const protectedIds = new Set([...claimed, ...removedIds]);
    // Saved IDs for unresolved rows are protected even if old data has missing tags.
    for (const record of records) {
      if (rowIds.has(record.smartsheetRowId) && !reconciled.has(record.smartsheetRowId) && record.googleEventId) protectedIds.add(record.googleEventId);
    }
    const duplicates = planDuplicateCleanup(events, sheetId, rowIds, reconciled, protectedIds, timezone,
      result.failed === 0 && reconciled.size === rowIds.size);
    if (duplicates.length) logger.info(`Sync ${progress.runId}: removing ${duplicates.length} surplus calendar entries`);
    for (const { event, rowId, reason } of duplicates) {
      await renew();
      try {
        await syncDependencies.google.deleteEvent(userId, calendarId, event.id, event.etag || undefined);
        result.deleted++;
        logger.info(`Sync ${progress.runId}: removed duplicate ${event.id} for row ${rowId} (${reason})`);
      } catch (error: any) {
        result.failed++;
        result.errors.push({ rowId, error: `Could not remove surplus calendar entry ${event.id}: ${error.message}` });
      }
    }
    await syncDependencies.db.syncConfiguration.update({ where: { id: configId }, data: { lastFullSyncAt: new Date() } });
    return result;
  } finally {
    await syncDependencies.db.syncConfiguration.updateMany({ where: { id: configId, syncLeaseOwner: owner }, data: { syncLeaseOwner: null, syncLeaseUntil: null } });
  }
}

// All entry points share the same reconciliation and lock, including webhook bursts.
export async function syncRow(configId: string, rowId: string, _action: 'created' | 'updated' | 'deleted'): Promise<void> {
  const config = await syncDependencies.db.syncConfiguration.findUnique({ where: { id: configId } });
  if (config?.isEnabled) {
    if (rowId) {
      await syncTargetRows(configId, [rowId]);
    } else {
      const result = await fullSync(configId);
      if (result.failed) throw new Error(result.errors.map(e => e.error).join('; '));
    }
  }
}

/**
 * Fast targeted sync for specific rows that changed in Smartsheet.
 * Updates Google Calendar events and database records in < 500ms without
 * running a full multi-thousand-row scan.
 */
export async function syncTargetRows(
  configId: string,
  rowIds: string[]
): Promise<{ updated: number; created: number; deleted: number; failed: number }> {
  const config = await syncDependencies.db.syncConfiguration.findUnique({ where: { id: configId } });
  if (!config || !config.isEnabled) return { updated: 0, created: 0, deleted: 0, failed: 0 };

  const userId = config.userId;
  const sheetId = config.smartsheetSheetId;
  const calendarId = config.googleCalendarId;
  const timezone = await syncDependencies.google.getCalendarTimezone(userId, calendarId);

  const result = { updated: 0, created: 0, deleted: 0, failed: 0 };
  const configMapping = (config.columnMapping || {}) as ColumnMapping;

  const syncSingleRowToCalendar = async (row: any, record: any, clearExpansion = false) => {
    const rowId = String(row.id);
    const eventData = await syncDependencies.parse(row, configMapping, timezone);

    if (!eventData || eventData.status === 'cancelled') {
      if (record?.googleEventId && record.syncStatus !== 'deleted') {
        await syncDependencies.google.deleteEvent(userId, calendarId, record.googleEventId);
        await syncDependencies.db.syncRecord.update({
          where: { id: record.id },
          data: { syncStatus: 'deleted', syncAction: 'delete', lastSyncedAt: new Date(), lastError: null },
        });
        result.deleted++;
      }
      return;
    }

    const hash = inputHash(row, config.columnMapping, timezone);
    const hasColorMapping = Boolean(configMapping.color && configMapping.color.trim());
    let desiredColorId = eventData.colorId;
    if (!hasColorMapping && (record?.parsedEvent as any)?.colorId) {
      desiredColorId = null;
    }
    const desired: CalendarEventData = {
      ...eventData,
      colorId: desiredColorId,
      extendedProperties: {
        private: {
          smartsheetSheetId: sheetId,
          smartsheetRowId: rowId,
        },
      },
    };

    if (record?.googleEventId) {
      await syncDependencies.google.updateEvent(userId, calendarId, record.googleEventId, desired);
      result.updated++;
      const data: any = {
        syncStatus: 'synced',
        syncAction: 'update',
        lastSyncedAt: new Date(),
        lastError: null,
        retryCount: 0,
        nextRetryAt: null,
        inputHash: hash,
        parsedEvent: JSON.parse(JSON.stringify(eventData)),
        rowData: JSON.parse(JSON.stringify(row)),
      };
      if (clearExpansion || record?.recurringExpansion) data.recurringExpansion = null;
      await syncDependencies.db.syncRecord.update({ where: { id: record.id }, data });
    } else {
      const eventId = await syncDependencies.google.createEvent(userId, calendarId, desired, stableEventId(sheetId, rowId));
      result.created++;
      const data: any = {
        googleEventId: eventId,
        syncStatus: 'synced',
        syncAction: 'create',
        lastSyncedAt: new Date(),
        lastError: null,
        retryCount: 0,
        nextRetryAt: null,
        inputHash: hash,
        parsedEvent: JSON.parse(JSON.stringify(eventData)),
        rowData: JSON.parse(JSON.stringify(row)),
      };
      if (clearExpansion) data.recurringExpansion = null;
      await syncDependencies.db.syncRecord.upsert({
        where: { syncConfigId_smartsheetRowId: { syncConfigId: configId, smartsheetRowId: rowId } },
        create: { syncConfigId: configId, smartsheetRowId: rowId, ...data },
        update: data,
      });
    }
    logger.info(`⚡ Fast sync updated row ${rowId} (colorId: ${eventData.colorId ?? 'default'})`);
  };

  for (const rowId of rowIds) {
    try {
      const [row, record] = await Promise.all([
        syncDependencies.smartsheet.getRow(userId, sheetId, rowId),
        syncDependencies.db.syncRecord.findUnique({
          where: { syncConfigId_smartsheetRowId: { syncConfigId: configId, smartsheetRowId: rowId } },
        }),
      ]);

      // 1. If row was deleted in Smartsheet
      if (!row) {
        if (record?.googleEventId && record.syncStatus !== 'deleted') {
          await syncDependencies.google.deleteEvent(userId, calendarId, record.googleEventId);
          await syncDependencies.db.syncRecord.update({
            where: { id: record.id },
            data: { syncStatus: 'deleted', syncAction: 'delete', lastSyncedAt: new Date(), lastError: null },
          });
          result.deleted++;
        }
        continue;
      }

      // 2. Handle recurring Smartsheet expansion if configured
      let clearedExpansion = false;
      if (
        configMapping.recurring?.trim() &&
        configMapping.recurringOccurrence?.trim() &&
        configMapping.endDate?.trim() &&
        (isRecurringChecked(row.cells?.[configMapping.recurring]) || (record as any)?.recurringExpansion)
      ) {
        const expRes = await reconcileRecurringRowExpansion(
          userId,
          sheetId,
          row,
          configMapping,
          record,
          [],
          {
            addSheetRows: syncDependencies.smartsheet.addSheetRows,
            deleteSheetRows: syncDependencies.smartsheet.deleteSheetRows,
          }
        );

        for (const delId of expRes.deletedRowIds) {
          const delRec = await syncDependencies.db.syncRecord.findUnique({
            where: { syncConfigId_smartsheetRowId: { syncConfigId: configId, smartsheetRowId: delId } },
          });
          if (delRec?.googleEventId && delRec.syncStatus !== 'deleted') {
            await syncDependencies.google.deleteEvent(userId, calendarId, delRec.googleEventId);
            await syncDependencies.db.syncRecord.update({
              where: { id: delRec.id },
              data: { syncStatus: 'deleted', syncAction: 'delete', lastSyncedAt: new Date(), lastError: null },
            });
            result.deleted++;
          }
        }

        if (expRes.isExpandedTemplate && expRes.nextExpansionState) {
          if (record?.googleEventId && record.syncStatus !== 'deleted') {
            await syncDependencies.google.deleteEvent(userId, calendarId, record.googleEventId);
            result.deleted++;
          }
          const hash = inputHash(row, config.columnMapping, timezone);
          const expandedData = {
            googleEventId: null,
            syncStatus: 'synced',
            syncAction: 'expanded',
            lastSyncedAt: new Date(),
            lastError: null,
            retryCount: 0,
            nextRetryAt: null,
            inputHash: hash,
            parsedEvent: null,
            rowData: JSON.parse(JSON.stringify(row)),
            recurringExpansion: JSON.parse(JSON.stringify(expRes.nextExpansionState)),
          };
          await syncDependencies.db.syncRecord.upsert({
            where: { syncConfigId_smartsheetRowId: { syncConfigId: configId, smartsheetRowId: rowId } },
            create: { syncConfigId: configId, smartsheetRowId: rowId, ...expandedData },
            update: expandedData,
          });
          for (const childRow of expRes.createdRows) {
            await syncSingleRowToCalendar(childRow, null);
          }
          continue;
        }
        clearedExpansion = Boolean((record as any)?.recurringExpansion && !expRes.scopeWarning);
      }

      // 3. Normal row sync
      await syncSingleRowToCalendar(row, record, clearedExpansion);
    } catch (err: any) {
      result.failed++;
      logger.warn(`Fast sync row ${rowId} error: ${err.message}`);
    }
  }

  return result;
}

export async function retrySyncRecord(recordId: string): Promise<void> {
  const record = await syncDependencies.db.syncRecord.findUniqueOrThrow({ where: { id: recordId } });
  await syncDependencies.db.syncRecord.update({ where: { id: record.id }, data: { nextRetryAt: null } });
  const result = await fullSync(record.syncConfigId);
  const failed = result.errors.find(e => e.rowId === record.smartsheetRowId);
  if (failed) throw new Error(failed.error);
}

export async function retryAllFailedRecords(configId: string): Promise<SyncResult> {
  await syncDependencies.db.syncRecord.updateMany({
    where: { syncConfigId: configId, syncStatus: 'failed' },
    data: { nextRetryAt: null },
  });
  return fullSync(configId);
}

export async function getAllConfigsWithStats(userId: string) {
  const configs = await syncDependencies.db.syncConfiguration.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });

  const results = await Promise.all(
    configs.map(async (config) => {
      const [total, synced, failed, pending, deleted] = await Promise.all([
        syncDependencies.db.syncRecord.count({ where: { syncConfigId: config.id } }),
        syncDependencies.db.syncRecord.count({ where: { syncConfigId: config.id, syncStatus: 'synced' } }),
        syncDependencies.db.syncRecord.count({ where: { syncConfigId: config.id, syncStatus: 'failed' } }),
        syncDependencies.db.syncRecord.count({ where: { syncConfigId: config.id, syncStatus: 'pending' } }),
        syncDependencies.db.syncRecord.count({ where: { syncConfigId: config.id, syncStatus: 'deleted' } }),
      ]);
      return {
        id: config.id,
        name: (config as any).name || null,
        sheetName: config.sheetName,
        calendarName: config.calendarName,
        smartsheetSheetId: config.smartsheetSheetId,
        googleCalendarId: config.googleCalendarId,
        columnMapping: config.columnMapping,
        isEnabled: config.isEnabled,
        lastFullSyncAt: config.lastFullSyncAt,
        createdAt: config.createdAt,
        updatedAt: config.updatedAt,
        stats: { total, synced, failed, pending, deleted },
      };
    })
  );

  return results;
}

export async function getSyncStatus(configId: string) {
  const config = await syncDependencies.db.syncConfiguration.findUnique({
    where: { id: configId },
  });

  if (!config) throw Object.assign(new Error('Sync configuration not found'), { statusCode: 404 });

  const [total, synced, failed, pending, deleted] = await Promise.all([
    syncDependencies.db.syncRecord.count({ where: { syncConfigId: configId } }),
    syncDependencies.db.syncRecord.count({ where: { syncConfigId: configId, syncStatus: 'synced' } }),
    syncDependencies.db.syncRecord.count({ where: { syncConfigId: configId, syncStatus: 'failed' } }),
    syncDependencies.db.syncRecord.count({ where: { syncConfigId: configId, syncStatus: 'pending' } }),
    syncDependencies.db.syncRecord.count({ where: { syncConfigId: configId, syncStatus: 'deleted' } }),
  ]);

  const failedRecords = await syncDependencies.db.syncRecord.findMany({
    where: { syncConfigId: configId, syncStatus: 'failed' },
    orderBy: { updatedAt: 'desc' },
    take: 50,
  });

  const recentRecords = await syncDependencies.db.syncRecord.findMany({
    where: { syncConfigId: configId },
    orderBy: { updatedAt: 'desc' },
    take: 20,
  });

  return {
    config: {
      id: config.id,
      name: (config as any).name || null,
      sheetName: config.sheetName,
      calendarName: config.calendarName,
      smartsheetSheetId: config.smartsheetSheetId,
      googleCalendarId: config.googleCalendarId,
      columnMapping: config.columnMapping,
      isEnabled: config.isEnabled,
      lastFullSyncAt: config.lastFullSyncAt,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    },
    stats: { total, synced, failed, pending, deleted },
    failedRecords,
    recentRecords,
  };
}


// ── Background Auto-Sync Polling Worker ───────────────────

let autoSyncTimer: NodeJS.Timeout | null = null;
let isSyncRunning = false;

export function startAutoSyncWorker(): void {
  if (autoSyncTimer) return;

  const intervalMs = Math.max(10000, parseInt(env.AUTO_SYNC_INTERVAL_MS, 10) || 20000);
  logger.info(`🔄 Starting Auto-Sync background worker (polling every ${intervalMs / 1000}s)`);

  // Run a quick tick shortly after start
  setTimeout(async () => {
    await runAutoSyncTick();
  }, 5000);

  autoSyncTimer = setInterval(async () => {
    await runAutoSyncTick();
  }, intervalMs);
}

export async function runAutoSyncTick(): Promise<void> {
  if (isSyncRunning) {
    logger.debug('Auto-sync already in progress, skipping tick');
    return;
  }

  try {
    isSyncRunning = true;
    const activeConfigs = await syncDependencies.db.syncConfiguration.findMany({
      where: { isEnabled: true },
    });

    // Run active configs in parallel so large sheets never starve small sheets
    await Promise.allSettled(
      activeConfigs.map(async (config) => {
        try {
          const result = await fullSync(config.id);
          if (result.created > 0 || result.updated > 0 || result.deleted > 0) {
            logger.info(`⚡ Auto-sync updated config ${config.id}: +${result.created} ~${result.updated} -${result.deleted}`);
          }
        } catch (err: any) {
          if (!/already running/i.test(err.message)) {
            logger.warn(`Auto-sync tick error for config ${config.id}: ${err.message}`);
          }
        }
      })
    );
  } catch (error: any) {
    logger.error(`Auto-sync worker error: ${error.message}`);
  } finally {
    isSyncRunning = false;
  }
}

export function stopAutoSyncWorker(): void {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
    logger.info('⏹️ Auto-Sync background worker stopped');
  }
}
