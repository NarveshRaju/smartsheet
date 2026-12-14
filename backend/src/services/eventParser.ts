import { curateEventWithGroq, validateAiEvent } from './groq.service.js';
import { logger } from '../utils/logger.js';
import { parseColorToGoogleColorId, matchHexToGoogleColor, mapSmartsheetFormatToColor } from '../utils/colorMapper.js';
import type { CalendarEventData, ColumnMapping } from '../types/index.js';



interface ParsedDateTimeResult {
  dateOnly: string; // YYYY-MM-DD
  dateTime?: string; // ISO string
  hasTime: boolean;
  isAllDay: boolean;
}

function isAllDayIndicator(val?: string): boolean {
  if (!val) return false;
  const lower = val.trim().toLowerCase();
  return (
    lower.includes('all day') ||
    lower.includes('allday') ||
    lower.includes('all-day') ||
    lower.includes('all_day') ||
    lower.includes('full day') ||
    lower.includes('fullday') ||
    lower.includes('whole day') ||
    lower === 'true' ||
    lower === 'yes' ||
    lower === 'y'
  );
}

export function parseDateComponents(dStr: string): { year: number; month: number; day: number } | null {
  if (!dStr || !dStr.trim()) return null;
  const s = dStr.trim();

  // 1. ISO: YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const month = parseInt(isoMatch[2], 10);
    const day = parseInt(isoMatch[3], 10);
    if (year >= 1900 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { year, month, day };
    }
  }

  // 2. US: MM/DD/YYYY or M/D/YYYY
  const usMatch = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (usMatch) {
    const first = parseInt(usMatch[1], 10);
    const second = parseInt(usMatch[2], 10);
    const year = parseInt(usMatch[3], 10);

    if (first > 12) {
      return { year, month: second, day: first };
    }
    return { year, month: first, day: second };
  }

  // 3. US 2-digit: MM/DD/YY or M/D/YY (e.g. 01/05/27 or 12/27/26)
  const us2Match = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})(?:\D|$)/);
  if (us2Match) {
    const first = parseInt(us2Match[1], 10);
    const second = parseInt(us2Match[2], 10);
    let year = parseInt(us2Match[3], 10);
    year = year < 70 ? 2000 + year : 1900 + year;

    if (first > 12) {
      return { year, month: second, day: first };
    }
    return { year, month: first, day: second };
  }

  // 4. Fallback standard date parse
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
    };
  }

  return null;
}

function parseTimeComponents(tStr: string): { hour: number; minute: number; second: number } | null {
  if (!tStr || !tStr.trim()) return null;
  const s = tStr.trim();

  // Match: "10:30:00 AM", "10:30 PM", "10:30am", "14:30", "9 AM", "9pm", "9:00"
  const match = s.match(/(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm)?/i);
  if (!match) return null;

  let hour = parseInt(match[1], 10);
  const minute = match[2] ? parseInt(match[2], 10) : 0;
  const second = match[3] ? parseInt(match[3], 10) : 0;
  const ampm = match[4]?.toLowerCase();

  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;

  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  return { hour, minute, second };
}

function parseSmartsheetDateTime(
  dateStr?: string,
  timeStr?: string,
  defaultHour: number = 9,
  defaultMinute: number = 0,
  fallbackToAllDay: boolean = false
): ParsedDateTimeResult | null {
  if (!dateStr || !dateStr.trim()) return null;

  const dStr = dateStr.trim();
  const tStr = timeStr ? timeStr.trim() : '';

  const dateComponents = parseDateComponents(dStr);
  if (!dateComponents) {
    logger.warn(`Could not parse date components from "${dateStr}"`);
    return null;
  }

  const { year, month, day } = dateComponents;
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  const dateOnly = `${y}-${m}-${d}`;

  // Extract time from timeStr or embedded in dateStr
  let timeComponents = parseTimeComponents(tStr);
  if (!timeComponents) {
    const embeddedMatch = dStr.match(/(?:T|\s+)(\d{1,2}(?::\d{2})?(?::\d{2})?\s*(?:am|pm)?)/i);
    if (embeddedMatch) {
      timeComponents = parseTimeComponents(embeddedMatch[1]);
    }
  }

  const hasTime = Boolean(timeComponents);
  const isAllDay = isAllDayIndicator(tStr) || isAllDayIndicator(dStr) || (!hasTime && fallbackToAllDay);

  if (isAllDay) {
    return {
      dateOnly,
      hasTime: false,
      isAllDay: true,
    };
  }

  const hour = timeComponents ? timeComponents.hour : defaultHour;
  const minute = timeComponents ? timeComponents.minute : defaultMinute;
  const second = timeComponents ? timeComponents.second : 0;

  const hStr = String(hour).padStart(2, '0');
  const minStr = String(minute).padStart(2, '0');
  const secStr = String(second).padStart(2, '0');

  // Format as floating ISO 8601 string without Z (anchored to calendar timeZone)
  const dateTime = `${dateOnly}T${hStr}:${minStr}:${secStr}`;

  return {
    dateOnly,
    dateTime,
    hasTime,
    isAllDay: false,
  };
}

export type WeekdayCode = 'SU' | 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA';
const WEEKDAY_CODES: WeekdayCode[] = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

const TRUTHY_TICK_VALUES = new Set(['true', 'yes', 'y', '1', '✓', '✔', '☑', 'checked', 'x']);

export function isRecurringChecked(cell: any): boolean {
  if (!cell) return false;
  if (typeof cell.value === 'boolean') return cell.value;
  const raw = String(cell.value ?? cell.displayValue ?? '').trim().toLowerCase();
  return TRUTHY_TICK_VALUES.has(raw);
}

export function parseRecurringDays(raw?: unknown): WeekdayCode[] {
  if (raw === undefined || raw === null) return [];
  const text = (Array.isArray(raw) ? raw.join(', ') : String(raw)).trim().toLowerCase();
  if (!text) return [];

  const matched = new Set<WeekdayCode>();
  if (/\bweekdays\b/.test(text)) {
    matched.add('MO');
    matched.add('TU');
    matched.add('WE');
    matched.add('TH');
    matched.add('FR');
  }
  if (/\bweekends\b/.test(text)) {
    matched.add('SA');
    matched.add('SU');
  }
  if (/\b(daily|everyday|every\s+day)\b/.test(text)) {
    for (const code of WEEKDAY_CODES) matched.add(code);
  }

  const patterns: Array<[WeekdayCode, RegExp]> = [
    ['SU', /\b(sundays?|sun|su)\b/],
    ['MO', /\b(mondays?|mon|mo)\b/],
    ['TU', /\b(tuesdays?|tues|tue|tu)\b/],
    ['WE', /\b(wednesdays?|weds|wed|we)\b/],
    ['TH', /\b(thursdays?|thurs|thur|thu|th)\b/],
    ['FR', /\b(fridays?|fri|fr)\b/],
    ['SA', /\b(saturdays?|sat|sa)\b/],
  ];

  for (const [code, regex] of patterns) {
    if (regex.test(text)) {
      matched.add(code);
    }
  }

  return WEEKDAY_CODES.filter((code) => matched.has(code));
}

function formatWallClock(timestamp: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(timestamp));
  const p = (type: string) => parts.find((x) => x.type === type)!.value;
  return `${p('year')}-${p('month')}-${p('day')}T${p('hour')}:${p('minute')}:${p('second')}`;
}

function endOfDayUntilUtc(endDateOnly: string, timezone: string): string {
  const compactFallback = `${endDateOnly.replace(/-/g, '')}T235959Z`;
  try {
    const local = `${endDateOnly}T23:59:59`;
    const nominal = Date.parse(`${local}Z`);
    if (isNaN(nominal)) return compactFallback;
    const candidates: number[] = [];
    for (const hours of [-36, 0, 36]) {
      const sample = nominal + hours * 3_600_000;
      const offset = Date.parse(`${formatWallClock(sample, timezone)}Z`) - sample;
      const instant = nominal - offset;
      if (formatWallClock(instant, timezone) === local) {
        candidates.push(instant);
      }
    }
    const resolved = candidates.length > 0
      ? Math.max(...candidates)
      : nominal - (Date.parse(`${formatWallClock(nominal, timezone)}Z`) - nominal);
    return new Date(resolved).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  } catch {
    return compactFallback;
  }
}

function buildWeeklyRRule(
  byDays: WeekdayCode[],
  endDateOnly: string,
  isAllDay: boolean,
  timezone: string
): string {
  const until = isAllDay
    ? endDateOnly.replace(/-/g, '')
    : endOfDayUntilUtc(endDateOnly, timezone);
  return `RRULE:FREQ=WEEKLY;BYDAY=${byDays.join(',')};UNTIL=${until}`;
}

function buildDailyRRule(endDateOnly: string, timezone: string): string {
  return `RRULE:FREQ=DAILY;UNTIL=${endOfDayUntilUtc(endDateOnly, timezone)}`;
}

function buildTimedOccurrenceBounds(
  occDate: string,
  startTimePart: string,
  endTimeStr?: string
): { startDateTime: string; endDateTime: string } {
  const occStartDateTime = `${occDate}T${startTimePart}`;
  const hasExplicitEndTime = Boolean(endTimeStr && endTimeStr.trim().length > 0);
  const endParsedOnOcc = hasExplicitEndTime
    ? parseSmartsheetDateTime(occDate, endTimeStr, 10, 0, false)
    : null;

  let occEndDateTime: string;
  if (endParsedOnOcc?.hasTime && endParsedOnOcc.dateTime) {
    if (endParsedOnOcc.dateTime <= occStartDateTime) {
      // Overnight occurrence ends the following day
      const endTimePart = endParsedOnOcc.dateTime.split('T')[1] || startTimePart;
      occEndDateTime = `${addDaysToDateString(occDate, 1)}T${endTimePart}`;
    } else {
      occEndDateTime = endParsedOnOcc.dateTime;
    }
  } else {
    const [h, min, s] = startTimePart.split(':').map(Number);
    let endH = (h || 0) + 1;
    let endDatePart = occDate;
    if (endH >= 24) {
      endH -= 24;
      endDatePart = addDaysToDateString(occDate, 1);
    }
    occEndDateTime = `${endDatePart}T${String(endH).padStart(2, '0')}:${String(min || 0).padStart(2, '0')}:${String(s || 0).padStart(2, '0')}`;
  }

  return { startDateTime: occStartDateTime, endDateTime: occEndDateTime };
}

export interface RecurrenceSpec {
  active: boolean;
  hasOccurrence: boolean;
  firstOccurrenceDate?: string;
  endDateOnly?: string;
  byDays?: WeekdayCode[];
}

export function resolveRecurrenceSpec(
  row: any,
  columnMapping: ColumnMapping,
  startDateOnly: string
): RecurrenceSpec {
  // Feature requires: recurring tick column, recurring occurrence day column, AND endDate column
  if (
    !columnMapping.recurring?.trim() ||
    !columnMapping.recurringOccurrence?.trim() ||
    !columnMapping.endDate?.trim()
  ) {
    return { active: false, hasOccurrence: false };
  }

  if (!isRecurringChecked(row.cells?.[columnMapping.recurring])) {
    return { active: false, hasOccurrence: false };
  }

  // Strictly only valid if end date is specified on this row
  const endCell = row.cells?.[columnMapping.endDate];
  const endDateStr = String(endCell?.value ?? endCell?.displayValue ?? '').trim();
  if (!endDateStr) {
    return { active: false, hasOccurrence: false };
  }

  const endComponents = parseDateComponents(endDateStr);
  if (!endComponents) {
    return { active: false, hasOccurrence: false };
  }

  const endDateOnly = `${String(endComponents.year).padStart(4, '0')}-${String(endComponents.month).padStart(2, '0')}-${String(endComponents.day).padStart(2, '0')}`;
  if (endDateOnly < startDateOnly) {
    return { active: false, hasOccurrence: false };
  }

  const occCell = row.cells?.[columnMapping.recurringOccurrence];
  const occRaw = occCell?.displayValue ?? occCell?.value;
  const byDays = parseRecurringDays(occRaw);
  if (byDays.length === 0) {
    return { active: false, hasOccurrence: false };
  }

  let firstOccurrenceDate: string | undefined;
  for (let i = 0; i < 7; i++) {
    const candidate = addDaysToDateString(startDateOnly, i);
    if (candidate > endDateOnly) break;
    const dow = new Date(`${candidate}T00:00:00Z`).getUTCDay();
    if (byDays.includes(WEEKDAY_CODES[dow])) {
      firstOccurrenceDate = candidate;
      break;
    }
  }

  if (!firstOccurrenceDate) {
    return { active: true, hasOccurrence: false };
  }

  return { active: true, hasOccurrence: true, firstOccurrenceDate, endDateOnly, byDays };
}

export function enumerateRecurringDates(
  startDateOnly: string,
  endDateOnly: string,
  byDays: WeekdayCode[],
  maxOccurrences: number = 366
): string[] {
  const dates: string[] = [];
  if (!startDateOnly || !endDateOnly || endDateOnly < startDateOnly || byDays.length === 0) {
    return dates;
  }
  let current = startDateOnly;
  while (current <= endDateOnly && dates.length < maxOccurrences) {
    const dow = new Date(`${current}T00:00:00Z`).getUTCDay();
    if (byDays.includes(WEEKDAY_CODES[dow])) {
      dates.push(current);
    }
    current = addDaysToDateString(current, 1);
  }
  return dates;
}

export function addDaysToDateString(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + days);
  const nextY = date.getUTCFullYear();
  const nextM = String(date.getUTCMonth() + 1).padStart(2, '0');
  const nextD = String(date.getUTCDate()).padStart(2, '0');
  return `${nextY}-${nextM}-${nextD}`;
}

function stripZFromDateTime(dt?: string): string | undefined {
  if (!dt) return undefined;
  return dt; // Preserve explicit source offsets.
}

function sanitizeCalendarEventRange(event: CalendarEventData, timezone: string): CalendarEventData {
  if (event.start.date) {
    // All-day event: end.date is exclusive in Google Calendar API
    let endDate = event.end.date || event.start.date;
    if (endDate <= event.start.date) {
      endDate = addDaysToDateString(event.start.date, 1);
    }
    return {
      ...event,
      start: { date: event.start.date, timeZone: timezone },
      end: { date: endDate, timeZone: timezone },
    };
  } else if (event.start.dateTime) {
    // Timed event: clean wall-clock datetime string
    let cleanStart = stripZFromDateTime(event.start.dateTime)!;
    let cleanEnd = stripZFromDateTime(event.end.dateTime);

    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(cleanStart)) {
      cleanStart = `${cleanStart}:00`;
    }

    if (!cleanEnd || cleanEnd <= cleanStart) {
      const [datePart, timePart] = cleanStart.split('T');
      if (timePart) {
        const [h, min, s] = timePart.split(':').map(Number);
        let endH = (h || 0) + 1;
        let endDatePart = datePart;
        if (endH >= 24) {
          endH -= 24;
          endDatePart = addDaysToDateString(datePart, 1);
        }
        cleanEnd = `${endDatePart}T${String(endH).padStart(2, '0')}:${String(min || 0).padStart(2, '0')}:${String(s || 0).padStart(2, '0')}`;
      } else {
        cleanEnd = `${cleanStart}`;
      }
    } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(cleanEnd)) {
      cleanEnd = `${cleanEnd}:00`;
    }

    return {
      ...event,
      start: { dateTime: cleanStart, timeZone: timezone },
      end: { dateTime: cleanEnd, timeZone: timezone },
    };
  }
  return event;
}

/**
 * Standard algorithmic row mapper.
 */
function mapRowToEventStandardInternal(
  row: any,
  columnMapping: ColumnMapping,
  timezone: string
): { event: CalendarEventData | null; skipAi?: boolean } {
  const getCellValue = (columnId: string | undefined): string | undefined => {
    if (!columnId || !row.cells[columnId]) return undefined;
    return row.cells[columnId].value?.toString() || row.cells[columnId].displayValue;
  };

  const title = getCellValue(columnMapping.title);
  if (!title) {
    logger.debug(`Row ${row.id}: No title found, skipping`);
    return { event: null, skipAi: true };
  }

  const startDateStr = getCellValue(columnMapping.startDate);
  const startTimeStr = getCellValue(columnMapping.startTime);
  const endDateStr = getCellValue(columnMapping.endDate);
  const endTimeStr = getCellValue(columnMapping.endTime);

  // 1. Start Date is strictly mandatory
  if (!startDateStr || !startDateStr.trim()) {
    logger.debug(`Row ${row.id}: Start date is blank, skipping calendar sync`);
    return { event: null, skipAi: true };
  }

  // 2. Start Time check:
  // If a start time column was configured in mapping, require explicit time / embedded time / all-day.
  // If no start time column was configured, default to an all-day event.
  const hasConfiguredStartTime = Boolean(columnMapping.startTime && columnMapping.startTime.trim().length > 0);
  const hasExplicitStartTime = Boolean(startTimeStr && startTimeStr.trim().length > 0);
  const dateHasEmbeddedTime = /\d{1,2}:\d{2}/.test(startDateStr.trim());
  const isExplicitAllDay = isAllDayIndicator(startTimeStr) || isAllDayIndicator(startDateStr);

  if (hasConfiguredStartTime && !hasExplicitStartTime && !dateHasEmbeddedTime && !isExplicitAllDay) {
    logger.debug(`Row ${row.id}: Start time is blank (configured start time column is empty), skipping calendar sync`);
    return { event: null, skipAi: true };
  }

  const fallbackToAllDay = !hasConfiguredStartTime;
  const startParsed = parseSmartsheetDateTime(startDateStr, startTimeStr, 9, 0, fallbackToAllDay);
  if (!startParsed) {
    logger.debug(`Row ${row.id}: Invalid start date "${startDateStr}", skipping`);
    return { event: null };
  }

  // If start time is neither a specific time nor an all-day event, skip calendar sync
  if (!startParsed.hasTime && !startParsed.isAllDay) {
    logger.debug(`Row ${row.id}: Start time is blank or invalid, skipping calendar sync`);
    return { event: null, skipAi: true };
  }

  const recurrenceSpec = resolveRecurrenceSpec(row, columnMapping, startParsed.dateOnly);
  if (recurrenceSpec.active && !recurrenceSpec.hasOccurrence) {
    logger.debug(`Row ${row.id}: No matching recurring weekday between ${startParsed.dateOnly} and endDate, skipping`);
    return { event: null, skipAi: true };
  }

  let event: CalendarEventData;

  if (recurrenceSpec.active && recurrenceSpec.hasOccurrence && recurrenceSpec.firstOccurrenceDate && recurrenceSpec.endDateOnly && recurrenceSpec.byDays) {
    const occDate = recurrenceSpec.firstOccurrenceDate;
    const rrule = buildWeeklyRRule(recurrenceSpec.byDays, recurrenceSpec.endDateOnly, startParsed.isAllDay, timezone);

    if (startParsed.isAllDay) {
      event = {
        summary: title,
        start: { date: occDate, timeZone: timezone },
        end: { date: addDaysToDateString(occDate, 1), timeZone: timezone },
        recurrence: [rrule],
      };
    } else {
      const startTimePart = startParsed.dateTime!.split('T')[1] || '09:00:00';
      const { startDateTime, endDateTime } = buildTimedOccurrenceBounds(occDate, startTimePart, endTimeStr);

      event = {
        summary: title,
        start: { dateTime: startDateTime, timeZone: timezone },
        end: { dateTime: endDateTime, timeZone: timezone },
        recurrence: [rrule],
      };
    }
  } else {
    const endParsed = parseSmartsheetDateTime(endDateStr || startDateStr, endTimeStr, 10, 0, fallbackToAllDay);

    if (startParsed.isAllDay) {
      // All-day event: end.date is exclusive in Google Calendar API
      let endDateOnly = endParsed?.dateOnly || startParsed.dateOnly;
      if (endDateOnly <= startParsed.dateOnly) {
        endDateOnly = addDaysToDateString(startParsed.dateOnly, 1);
      } else {
        // In Smartsheet, a date range like 01/05/27 to 01/07/27 is inclusive.
        // In Google Calendar API, end.date is exclusive. So add 1 day to make it cover through the end date.
        endDateOnly = addDaysToDateString(endDateOnly, 1);
      }
      event = {
        summary: title,
        start: { date: startParsed.dateOnly, timeZone: timezone },
        end: { date: endDateOnly, timeZone: timezone },
      };
    } else if (endDateStr && endParsed?.dateOnly && endParsed.dateOnly > startParsed.dateOnly) {
      // Multi-day timed event: repeat daily from startDate through endDate using startTime -> endTime on each day
      const startTimePart = startParsed.dateTime!.split('T')[1] || '09:00:00';
      const { startDateTime, endDateTime } = buildTimedOccurrenceBounds(startParsed.dateOnly, startTimePart, endTimeStr);
      event = {
        summary: title,
        start: { dateTime: startDateTime, timeZone: timezone },
        end: { dateTime: endDateTime, timeZone: timezone },
        recurrence: [buildDailyRRule(endParsed.dateOnly, timezone)],
      };
    } else {
      // Single-day timed event: both start and end MUST be dateTime for Google Calendar
      const startTimePart = startParsed.dateTime!.split('T')[1] || '09:00:00';
      const { startDateTime, endDateTime } = buildTimedOccurrenceBounds(startParsed.dateOnly, startTimePart, endTimeStr);

      event = {
        summary: title,
        start: { dateTime: startDateTime, timeZone: timezone },
        end: { dateTime: endDateTime, timeZone: timezone },
      };
    }
  }

  const description = getCellValue(columnMapping.description);
  if (description) event.description = description;

  const location = getCellValue(columnMapping.location);
  if (location) event.location = location;

  const attendee = getCellValue(columnMapping.attendee);
  if (attendee) {
    event.attendees = attendee
      .split(/[,;\s]+/)
      .filter((e) => e.includes('@'))
      .map((email) => ({ email: email.trim() }));
  }

  const status = getCellValue(columnMapping.status);
  if (status) {
    const statusLower = status.toLowerCase();
    if (statusLower.includes('cancel')) {
      event.status = 'cancelled';
    } else if (statusLower.includes('tentative')) {
      event.status = 'tentative';
    } else {
      event.status = 'confirmed';
    }
  }

  const resolvedColorId = resolveRowColorId(row, columnMapping);
  if (resolvedColorId !== undefined) {
    event.colorId = resolvedColorId;
  }

  return { event: sanitizeCalendarEventRange(event, timezone) };
}

/**
 * Standard algorithmic row mapper.
 */
function mapRowToEventStandard(
  row: any,
  columnMapping: ColumnMapping,
  timezone: string
): CalendarEventData | null {
  return mapRowToEventStandardInternal(row, columnMapping, timezone).event;
}

/**
 * Resolves the Google Calendar colorId for a Smartsheet row.
 * Returns:
 * - string ('1'-'11') if color column is configured in mapping and a color is resolved
 * - null if color column is configured in mapping, but this row has no color (clears event color)
 * - undefined if color column is NOT configured in mapping (never assigns any color)
 */
export function resolveRowColorId(
  row: any,
  columnMapping: ColumnMapping
): string | null | undefined {
  // If color column is NOT configured in mapping, NEVER assign any color of our own!
  if (!columnMapping.color || !columnMapping.color.trim()) {
    return undefined;
  }

  const colorCell = row.cells?.[columnMapping.color];
  const cellVal = colorCell?.value?.toString() || colorCell?.displayValue;
  const cellFormat = colorCell?.format;
  const rowFormat = row.format;

  // 1a. Direct Google Color ID ('1'-'11') or Hex code in cell value
  if (cellVal) {
    const trimmed = cellVal.trim();
    if (/^(?:[1-9]|1[01])$/.test(trimmed)) {
      return trimmed;
    }
    if (/^#?[0-9a-fA-F]{3}$|^#?[0-9a-fA-F]{6}$/.test(trimmed)) {
      const hexMatch = matchHexToGoogleColor(trimmed);
      if (hexMatch) return hexMatch;
    }
  }

  // 1b. Cell background fill color format (from Smartsheet formatting)
  const cellFormatColor = mapSmartsheetFormatToColor(cellFormat);
  if (cellFormatColor) return cellFormatColor;

  // 1c. Row-level background color format
  const rowFormatColor = mapSmartsheetFormatToColor(rowFormat);
  if (rowFormatColor) return rowFormatColor;

  // 1d. Value keywords (for known colored subcategories like Promo Slide, 2x3 Signs, Decals/Stickers)
  if (cellVal) {
    const kwColor = parseColorToGoogleColorId(cellVal, undefined);
    if (kwColor) return kwColor;

    // Fallback: If mapped color cell has a value, check if the row has a "Category" cell to inherit the category color
    for (const cell of Object.values(row.cells || {}) as any[]) {
      const title = cell?.columnTitle?.toLowerCase()?.trim();
      if (title === 'category' && cell?.value) {
        const catColor = parseColorToGoogleColorId(String(cell.value), undefined);
        if (catColor) return catColor;
      }
    }
  }

  // Explicit color column was mapped, but this row has no color:
  // Return null so the calendar event is left as default calendar color.
  return null;
}

/**
 * Map a Smartsheet row to Google Calendar event data.
 * Parse unambiguous structured values locally; defer complex input to validated AI.
 */
export async function mapRowToEvent(
  row: any,
  columnMapping: ColumnMapping,
  timezone: string
): Promise<CalendarEventData | null> {
  const value = (id?: string) => id ? String(row.cells?.[id]?.value ?? row.cells?.[id]?.displayValue ?? '').trim() : '';
  const title = value(columnMapping.title);
  const start = value(columnMapping.startDate);
  const time = value(columnMapping.startTime);
  if (!title || !start) return null;

  // If a start time column was configured in mapping, but this row has an empty time value,
  // and start has no embedded time and is not all-day, skip it (preserves explicit requirement when mapped)
  const hasConfiguredStartTime = Boolean(columnMapping.startTime && columnMapping.startTime.trim().length > 0);
  if (hasConfiguredStartTime && !time && !/T\d{2}:\d{2}/.test(start) && !isAllDayIndicator(start)) {
    return null;
  }

  const endDate = value(columnMapping.endDate);
  const endTime = value(columnMapping.endTime);

  let event: CalendarEventData | null = null;
  if (!time && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?$/.test(start) && !endTime) {
    const normalize = (v: string) => v.replace(/(T\d{2}:\d{2})(?=Z|[+-]|$)/, '$1:00');
    const rec = resolveRecurrenceSpec(row, columnMapping, start.slice(0, 10));
    if (rec.active && !rec.hasOccurrence) return null;
    const baseStandard = mapRowToEventStandard(row, columnMapping, timezone);
    if (rec.active && rec.hasOccurrence && rec.firstOccurrenceDate && rec.endDateOnly && rec.byDays) {
      const startTime = normalize(rec.firstOccurrenceDate + start.slice(10));
      const end = new Date(Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(startTime) ? startTime : startTime + 'Z') + 3600000).toISOString().replace('.000Z', /Z$|[+-]\d{2}:\d{2}$/.test(startTime) ? 'Z' : '');
      const rrule = buildWeeklyRRule(rec.byDays, rec.endDateOnly, false, timezone);
      event = validateAiEvent({ ...baseStandard, summary: title, start: { dateTime: startTime }, end: { dateTime: end }, recurrence: [rrule] }, timezone);
    } else {
      const startTime = normalize(start);
      const end = endDate ? normalize(endDate) : new Date(Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(startTime) ? startTime : startTime + 'Z') + 3600000).toISOString().replace('.000Z', /Z$|[+-]\d{2}:\d{2}$/.test(startTime) ? 'Z' : '');
      event = validateAiEvent({ ...baseStandard, summary: title, start: { dateTime: startTime }, end: { dateTime: end } }, timezone);
    }
  } else {
    // Try standard algorithmic parsing first (covers ISO dates, US dates, all-day, timed)
    const standardResult = mapRowToEventStandardInternal(row, columnMapping, timezone);
    if (standardResult.event) {
      event = standardResult.event;
    } else if (standardResult.skipAi) {
      return null;
    } else {
      event = await curateEventWithGroq(row, columnMapping, timezone);
    }
  }

  if (event) {
    const resolvedColorId = resolveRowColorId(row, columnMapping);
    if (resolvedColorId !== undefined) {
      event.colorId = resolvedColorId;
    }
  }

  return event;
}

