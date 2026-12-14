import test from 'node:test';
import assert from 'node:assert/strict';
import { eventFingerprint, sameEvent, stableEventId, inputHash } from '../src/utils/eventIdentity.js';
import { mapRowToEvent } from '../src/services/eventParser.js';
import { validateAiEvent, retryDelay } from '../src/services/groq.service.js';
import { fullSync, syncDependencies } from '../src/services/sync.service.js';

const zone = 'Asia/Kolkata';
const event = (hour = '09') => ({ summary: 'Meeting', start: { dateTime: `2026-09-18T${hour}:00:00`, timeZone: zone }, end: { dateTime: `2026-09-18T${Number(hour)+1}:00:00`, timeZone: zone } });
const mapping = { title: 'title', startDate: 'date', startTime: 'time' };
const row = (id: string, time = '09:00') => ({ id, cells: { title: { value: 'Meeting' }, date: { value: '2026-09-18' }, time: { value: time } } });

test('same name at different times and different durations stay distinct', () => {
  assert.notEqual(eventFingerprint(event(), zone), eventFingerprint(event('10'), zone));
  assert.notEqual(eventFingerprint(event(), zone), eventFingerprint({ ...event(), end: event('10').end }, zone));
  assert.notEqual(eventFingerprint({ ...event(), summary: '日本語' }, zone), eventFingerprint({ ...event(), summary: '中文' }, zone));
});
test('offset and wall-clock times match, all-day does not match timed', () => {
  const offset = { ...event(), start: { dateTime: '2026-09-18T03:30:00Z', timeZone: zone }, end: { dateTime: '2026-09-18T10:00:00+05:30', timeZone: zone } };
  assert.equal(eventFingerprint(offset, zone), eventFingerprint(event(), zone));
  assert.notEqual(eventFingerprint({ summary: 'Meeting', start: { date: '2026-09-18' }, end: { date: '2026-09-19' } }, zone), eventFingerprint(event(), zone));
  assert.equal(sameEvent(event(), { ...offset, status: 'confirmed' }, zone), true);
});
test('stable IDs and input hashes cover mapping and timezone changes', () => {
  assert.match(stableEventId('s','r'), /^[0-9a-f]{64}$/);
  assert.equal(stableEventId('s','r'), stableEventId('s','r'));
  assert.notEqual(stableEventId('s','r'), stableEventId('s2','r'));
  assert.notEqual(inputHash(row('r'),mapping,zone),inputHash(row('r'),mapping,'UTC'));
  assert.notEqual(inputHash(row('r'),mapping,zone),inputHash(row('r'),{...mapping, title:'new'},zone));
});
test('structured date parsing, missing fields, all-day and explicit timezone', async () => {
  assert.equal((await mapRowToEvent(row('1'),mapping,zone))?.start.dateTime,'2026-09-18T09:00:00');
  assert.equal(await mapRowToEvent(row('1',''),mapping,zone),null);
  assert.equal((await mapRowToEvent(row('1','all day'),mapping,zone))?.end.date,'2026-09-19');
  const embedded = row('1',''); embedded.cells.date.value='2026-09-18T09:00:00Z';
  assert.equal((await mapRowToEvent(embedded,mapping,zone))?.start.dateTime,'2026-09-18T09:00:00Z');
});
test('AI validation rejects impossible dates, missing fields, reversed ranges and invalid emails', () => {
  assert.throws(() => validateAiEvent({ ...event(), start: { dateTime: '2026-02-30T09:00:00' } },zone));
  assert.throws(() => validateAiEvent({ skip: true },zone));
  assert.throws(() => validateAiEvent({ ...event(), end: event().start },zone));
  assert.throws(() => validateAiEvent({ ...event(), attendees:[{email:'invented'}] },zone));
  assert.equal(retryDelay('120'),120000);
  assert.equal(retryDelay('junk'),60000);
});

function setup(rows: any[], events: any[] = [], records: any[] = [], customMapping: any = mapping) {
  const writes: any[] = []; const creates: any[] = []; const deletes: string[] = [];
  let parses = 0;
  const config = { id: 'config', userId: 'user', googleCalendarId: 'calendar', smartsheetSheetId: 'sheet', columnMapping: customMapping, isEnabled:true };
  syncDependencies.db = {
    syncConfiguration: { updateMany: async () => ({count:1}), findUniqueOrThrow: async () => config, update: async () => config },
    syncRecord: {
      findMany: async () => records,
      upsert: async ({where,create,update}:any) => {
        const existing=records.find(r => r.smartsheetRowId===where.syncConfigId_smartsheetRowId.smartsheetRowId);
        if(existing) Object.assign(existing,update); else records.push({id:String(records.length),...create});
      },
      update: async ({where,data}:any) => Object.assign(records.find(r=>r.id===where.id),data),
    },
  } as any;
  syncDependencies.smartsheet.getSheetRows = async () => rows;
  syncDependencies.smartsheet.addSheetRows = undefined as any;
  syncDependencies.smartsheet.deleteSheetRows = undefined as any;
  syncDependencies.google.getCalendarTimezone = async () => zone;
  syncDependencies.google.listCalendarEvents = async () => events;
  syncDependencies.google.createEvent = async (_u,_c,data,id) => { creates.push(data);events.push({id,...data});return id; };
  syncDependencies.google.updateEvent = async (_u,_c,id,data) => { writes.push(data);Object.assign(events.find(e=>e.id===id),data); };
  syncDependencies.google.deleteEvent = async (_u,_c,id) => {deletes.push(id);const found=events.find(e=>e.id===id);if(found)found.status='cancelled';};
  syncDependencies.parse = async (r,m,t) => {parses++;return mapRowToEvent(r,m,t);};
  return {writes,creates,deletes,records,get parses(){return parses;}};
}
test('integration: two same-name times create two events; second sync has zero writes or parses', async () => {
  const state=setup([row('1'),row('2','10:00')]);
  assert.equal((await fullSync('config')).created,2);
  assert.equal(state.creates.length,2);
  assert.equal((await fullSync('config')).updated,0);
  assert.equal(state.creates.length,2);assert.equal(state.writes.length,0);assert.equal(state.parses,2);
});
test('integration: exact existing event is adopted; different time is created', async () => {
  const state=setup([row('1'),row('2','10:00')],[{id:'old',...event()}]);
  const result=await fullSync('config');
  assert.equal(result.created,1);assert.equal(result.updated,1);
  assert.equal(state.records.find(r=>r.smartsheetRowId==='1').googleEventId,'old');
});
test('integration: tagged event from another sheet is never adopted', async () => {
  const state=setup([row('1')],[{id:'foreign',...event(),extendedProperties:{private:{smartsheetSheetId:'other',smartsheetRowId:'1'}}}]);
  assert.equal((await fullSync('config')).created,1);assert.equal(state.writes.length,0);
});
test('integration: failed calendar read aborts without writes', async () => {
  const state=setup([row('1')]);syncDependencies.google.listCalendarEvents=async()=>{throw new Error('offline');};
  await assert.rejects(fullSync('config'),/offline/);assert.equal(state.creates.length,0);
});
test('integration: AI failure preserves existing event and is retryable', async () => {
  const state=setup([row('1')],[{id:'old',...event()}],[{id:'r',smartsheetRowId:'1',googleEventId:'old',syncStatus:'synced'}]);
  syncDependencies.parse=async()=>{throw new Error('AI rate limit');};
  assert.equal((await fullSync('config')).failed,1);
  assert.equal(state.deletes.length,0);assert.equal(state.writes.length,0);assert.equal(state.records[0].syncStatus,'failed');
});
test('integration: overlapping sync calls share one run and DB lease prevents cross-process work', async () => {
  const state=setup([row('1')]);await Promise.all([fullSync('config'),fullSync('config')]);assert.equal(state.creates.length,1);
  (syncDependencies.db.syncConfiguration as any).updateMany=async()=>({count:0});
  await assert.rejects(fullSync('config'),/already running/);
});
test('integration: deleted source row removes only its own tagged event', async () => {
  const state=setup([],[{id:'old',...event(),extendedProperties:{private:{smartsheetSheetId:'sheet',smartsheetRowId:'1'}}}],
    [{id:'r',smartsheetRowId:'1',googleEventId:'old',syncStatus:'synced'}]);
  assert.equal((await fullSync('config')).deleted,1);assert.deepEqual(state.deletes,['old']);
});

test('DST repeated instants stay separate; ambiguous wall clocks require offsets', () => {
  const e = (offset:string) => ({ summary:'Meeting',start:{dateTime:`2026-11-01T01:15:00${offset}`},end:{dateTime:`2026-11-01T01:30:00${offset}`} });
  assert.notEqual(eventFingerprint(e('-04:00'),'America/New_York'),eventFingerprint(e('-05:00'),'America/New_York'));
  assert.throws(()=>eventFingerprint(e(''),'America/New_York'),/Ambiguous/);
});
test('integration: insert succeeded but database save failed; next run adopts tagged event', async () => {
  const state=setup([row('1')]);
  const upsert=syncDependencies.db.syncRecord.upsert;
  let fail=true;
  (syncDependencies.db.syncRecord as any).upsert=async(args:any)=>{
    if(fail){fail=false;throw new Error('DB temporarily unavailable');}
    return upsert(args);
  };
  assert.equal((await fullSync('config')).failed,1);
  state.records[0].nextRetryAt=null;
  assert.equal((await fullSync('config')).created,0);
  assert.equal(state.creates.length,1);
  assert.equal(state.records[0].syncStatus,'synced');
});
test('integration: cancelled source never creates a new calendar entry', async () => {
  const state=setup([row('1')]);
  syncDependencies.parse=async()=>({...event(),status:'cancelled'});
  await fullSync('config');await fullSync('config');
  assert.equal(state.creates.length,0);
});
test('integration: mapping changes invalidate cache and update linked event', async () => {
  const source=row('1');const state=setup([source]);await fullSync('config');
  source.cells.time.value='10:00';
  assert.equal((await fullSync('config')).updated,1);
  assert.equal(state.creates.length,1);assert.equal(state.parses,2);
});

test('integration: malformed AI row cannot starve other rows on scheduled runs', async () => {
  const state=setup([row('bad'),row('good')]);
  let slot=false;
  syncDependencies.parse=async(r)=>{
    if(slot) throw new Error('AI quota cooldown');
    slot=true;
    if(r.id==='bad') throw new Error('AI extraction failed');
    return event();
  };
  assert.equal((await fullSync('config')).failed,2);
  for(const r of state.records) r.nextRetryAt=null;
  slot=false;
  await fullSync('config');
  assert.equal(state.creates.length,1);
  assert.equal(state.records.find(r=>r.smartsheetRowId==='good').syncStatus,'synced');
});
test('integration: correcting a failed row bypasses its old backoff immediately', async () => {
  const source=row('1');const state=setup([source]);
  syncDependencies.parse=async()=>{throw new Error('invalid time');};await fullSync('config');
  source.cells.time.value='10:00';syncDependencies.parse=mapRowToEvent;
  assert.equal((await fullSync('config')).created,1);assert.equal(state.records[0].syncStatus,'synced');
});

test('progress completes with accurate counts and is scoped to its configuration', async () => {
  const { getRun, startFullSync } = await import('../src/services/sync.service.js');
  setup([row('1'),row('2','10:00')]);
  const run=startFullSync('config');
  assert.equal(run.status,'running');
  await fullSync('config');
  const final=getRun('config',run.runId)!;
  assert.equal(final.status,'completed');assert.equal(final.processed,2);assert.equal(final.total,2);
  assert.equal(final.result?.created,2);assert.equal(getRun('other',run.runId),undefined);
});
test('progress records errors instead of staying running forever', async () => {
  const { getRun, startFullSync } = await import('../src/services/sync.service.js');
  setup([row('1')]);syncDependencies.google.listCalendarEvents=async()=>{throw new Error('Calendar unavailable');};
  const run=startFullSync('config');await assert.rejects(fullSync('config'));
  assert.equal(getRun('config',run.runId)?.status,'failed');
  assert.equal(getRun('config',run.runId)?.error,'Calendar unavailable');
});

const owned = (id:string, rowId:string, hour='09', sheetId='sheet') => ({ id, ...event(hour), etag:'snapshot-'+id, extendedProperties:{private:{smartsheetSheetId:sheetId,smartsheetRowId:rowId}} });
test('duplicates: one source row retains its saved event and deletes all tagged copies, including wrong old times', async () => {
  const events=[owned('keep','1'),owned('copy1','1'),owned('copy2','1','10')];
  const records=[{id:'r',smartsheetRowId:'1',googleEventId:'keep',syncStatus:'synced',inputHash:inputHash(row('1'),mapping,zone),parsedEvent:event()}];
  const state=setup([row('1')],events,records);
  assert.equal((await fullSync('config')).deleted,2);assert.deepEqual(state.deletes.sort(),['copy1','copy2']);
  assert.equal(state.writes.length,0);assert.equal(state.creates.length,0);
  assert.equal((await fullSync('config')).deleted,0);
});
test('duplicates: two identical source rows retain two events, one per row', async () => {
  const events=[owned('a','1'),owned('b','1'),owned('c','2'),owned('d','2')];
  const state=setup([row('1'),row('2')],events);
  const result=await fullSync('config');assert.equal(result.created,0);assert.equal(result.deleted,2);
  assert.equal(new Set(state.records.map(r=>r.googleEventId)).size,2);
  for(const record of state.records) assert.ok(!state.deletes.includes(record.googleEventId));
});
test('duplicates: three untagged exact copies become one for one source row', async () => {
  const state=setup([row('1')],[{id:'a',...event()},{id:'b',...event()},{id:'c',...event()}]);
  assert.equal((await fullSync('config')).deleted,2);assert.equal(state.creates.length,0);
  assert.equal(state.deletes.includes(state.records[0].googleEventId),false);
});
test('duplicates: identical untagged copies are allocated to all source rows before removing excess', async () => {
  const state=setup([row('1'),row('2')],[{id:'a',...event()},{id:'b',...event()},{id:'c',...event()}]);
  assert.equal((await fullSync('config')).deleted,1);assert.equal(state.records.length,2);
  assert.equal(new Set(state.records.map(r=>r.googleEventId)).size,2);
});
test('duplicates: different times, other sheets, recurrence and different notes are retained', async () => {
  const state=setup([row('1')],[owned('keep','1'),owned('foreign','1','09','other'),
    {id:'different-time',...event('10')},{id:'notes',...event(),description:'Separate activity'},
    {id:'series',...event(),recurrence:['RRULE:FREQ=DAILY']},
    {id:'partial-other-tag',...event(),extendedProperties:{private:{smartsheetSheetId:'other'}}}]);
  assert.equal((await fullSync('config')).deleted,0);assert.equal(state.deletes.length,0);
});
test('duplicates: unresolved source rows and unowned copies survive extraction failure', async () => {
  const state=setup([row('1'),row('2')],[owned('a','1'),owned('b','1'),{id:'legacy',...event()},owned('c','2')]);
  syncDependencies.parse=async(r,m,t)=>{if(r.id==='1')throw new Error('AI rate limit');return mapRowToEvent(r,m,t);};
  assert.equal((await fullSync('config')).failed,1);assert.deepEqual(state.deletes,[]);
});
test('duplicates: no cleanup occurs before survivor is persisted', async () => {
  const state=setup([row('1')],[owned('a','1'),owned('b','1')]);
  const save=syncDependencies.db.syncRecord.upsert;let fail=true;
  (syncDependencies.db.syncRecord as any).upsert=async(args:any)=>{if(fail){fail=false;throw new Error('DB failed');}return save(args);};
  assert.equal((await fullSync('config')).failed,1);assert.deepEqual(state.deletes,[]);
});
test('duplicates: removed source row deletes every owned copy even after records were lost', async () => {
  const state=setup([],[owned('a','gone'),owned('b','gone'),owned('foreign','gone','09','other')]);
  assert.equal((await fullSync('config')).deleted,2);assert.deepEqual(state.deletes.sort(),['a','b']);
});
test('duplicates: cleanup passes ETag and retries failed deletions on next sync', async () => {
  const state=setup([row('1')],[owned('a','1'),owned('b','1')]);
  const remove=syncDependencies.google.deleteEvent;
  syncDependencies.google.deleteEvent=async(_u,_c,id,etag)=>{assert.equal(etag,'snapshot-'+id);throw new Error('Precondition failed');};
  const result=await fullSync('config');assert.equal(result.failed,1);assert.equal(result.deleted,0);
  syncDependencies.google.deleteEvent=remove;
  assert.equal((await fullSync('config')).deleted,1);assert.deepEqual(state.deletes,['b']);
});

test('all-day to timed and back updates the same event and removes obsolete Google fields', async () => {
  const { buildCalendarPatch }=await import('../src/utils/calendarPatch.js');
  const source=row('1','all day');const events:any[]=[];const state=setup([source],events);
  await fullSync('config');const originalId=state.records[0].googleEventId;
  events[0].colorId='7';
  // Model nested PATCH semantics: omitted date/dateTime fields remain on Google.
  const merge=(target:any,patch:any)=>{
    for(const [key,value] of Object.entries(patch)) {
      if(value===null) delete target[key];
      else if(typeof value==='object'&&!Array.isArray(value)) {target[key] ||= {};merge(target[key],value);}
      else target[key]=value;
    }
  };
  syncDependencies.google.updateEvent=async(_u,_c,id,data)=>{merge(events.find(e=>e.id===id),JSON.parse(JSON.stringify(buildCalendarPatch(data))));};
  source.cells.time.value='14:30';
  assert.equal((await fullSync('config')).updated,1);
  assert.equal(events[0].start.dateTime,'2026-09-18T14:30:00');
  assert.equal(events[0].end.dateTime,'2026-09-18T15:30:00');
  assert.equal(events[0].start.date,undefined);assert.equal(events[0].end.date,undefined);
  assert.equal(events[0].colorId,'7');assert.equal(state.records[0].googleEventId,originalId);
  assert.equal((await fullSync('config')).updated,0);
  source.cells.time.value='all day';
  assert.equal((await fullSync('config')).updated,1);
  assert.equal(events[0].start.date,'2026-09-18');assert.equal(events[0].end.date,'2026-09-19');
  assert.equal(events[0].start.dateTime,undefined);assert.equal(events[0].end.dateTime,undefined);
  assert.equal(events[0].start.timeZone,undefined);assert.equal(events[0].end.timeZone,undefined);
  assert.equal(state.creates.length,1);assert.equal(state.deletes.length,0);
  assert.equal((await fullSync('config')).updated,0);
});
test('calendar patch rejects mixed all-day and timed boundaries before sending', async () => {
  const {buildCalendarPatch}=await import('../src/utils/calendarPatch.js');
  assert.throws(()=>buildCalendarPatch({...event(),end:{date:'2026-09-19',timeZone:zone}}),/same date type/);
});

test('integration: recurring row creates series, adopts owned series idempotently, updates, clears, and deletes', async () => {
  const { buildCalendarPatch } = await import('../src/utils/calendarPatch.js');
  const recMapping = {
    title: 'title',
    startDate: 'date',
    endDate: 'endDate',
    recurring: 'rec',
    recurringOccurrence: 'occ',
  };
  const recRow: any = {
    id: '10',
    cells: {
      title: { value: 'Midweek Prayer' },
      date: { value: '2026-12-01' },
      endDate: { value: '2026-12-31' },
      rec: { value: true },
      occ: { value: 'Wednesday' },
    },
  };
  const rows = [recRow];
  const events: any[] = [];
  const state = setup(rows, events, [], recMapping);
  const merge = (target: any, patch: any) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete target[key];
      else if (typeof value === 'object' && !Array.isArray(value)) { target[key] ||= {}; merge(target[key], value); }
      else target[key] = value;
    }
  };
  syncDependencies.google.updateEvent = async (_u, _c, id, data) => {
    merge(events.find(e => e.id === id), JSON.parse(JSON.stringify(buildCalendarPatch(data))));
  };

  // 1. Initial sync creates 1 recurring event
  const r1 = await fullSync('config');
  assert.equal(r1.created, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].start.date, '2026-12-02');
  assert.equal(events[0].end.date, '2026-12-03');
  assert.deepEqual(events[0].recurrence, ['RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20261231']);

  // 2. Simulate Google returning reordered RRULE with WKST=SU -> 0 writes on second sync
  events[0].recurrence = ['RRULE:FREQ=WEEKLY;WKST=SU;UNTIL=20261231;BYDAY=WE'];
  const r2 = await fullSync('config');
  assert.equal(r2.created, 0);
  assert.equal(r2.updated, 0);
  assert.equal(r2.deleted, 0);
  assert.equal(state.creates.length, 1);

  // 3. Change recurring day to Friday -> updates the same event
  recRow.cells.occ.value = 'Friday';
  const r3 = await fullSync('config');
  assert.equal(r3.updated, 1);
  assert.equal(events[0].start.date, '2026-12-04');
  assert.deepEqual(events[0].recurrence, ['RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20261231']);

  // 4. Clear endDate -> recurring deactivates and clears RRULE on existing event
  recRow.cells.endDate.value = '';
  const r4 = await fullSync('config');
  assert.equal(r4.updated, 1);
  assert.equal(events[0].start.date, '2026-12-01');
  assert.equal(events[0].recurrence, undefined);

  // 5. Re-enable recurring then delete row -> recurring event is deleted cleanly
  recRow.cells.endDate.value = '2026-12-31';
  await fullSync('config');
  assert.deepEqual(events[0].recurrence, ['RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20261231']);
  rows.length = 0;
  const r6 = await fullSync('config');
  assert.equal(r6.deleted, 1);
  assert.equal(events[0].status, 'cancelled');
  assert.equal(state.deletes.length, 1);
});

test('integration: recurring row expands into Smartsheet occurrence rows without endDate/recurring/occ and syncs 1-to-1 to Google Calendar', async () => {
  const recMapping = {
    title: '101',
    startDate: '102',
    startTime: '103',
    endDate: '104',
    endTime: '105',
    location: '106',
    recurring: '107',
    recurringOccurrence: '108',
  };
  const parentRow: any = {
    id: '5001',
    cells: {
      '101': { value: 'High School Service' },
      '102': { value: '2026-12-01' }, // Tue
      '103': { value: '7:00 PM' },
      '104': { value: '2026-12-16' }, // Wed -> Wednesdays in range: Dec 2, Dec 9, Dec 16
      '105': { value: '8:30 PM' },
      '106': { value: 'SB all areas' },
      '107': { value: true },
      '108': { value: 'Wednesday' },
      '109': { value: 'Wed', hasFormula: true },
      '110': { value: '2026-12-01', isSystem: true },
    },
  };
  const rows: any[] = [parentRow];
  const events: any[] = [];
  const state = setup(rows, events, [], recMapping);

  let nextId = 6001;
  let addCalls = 0;
  let deleteCalls = 0;
  syncDependencies.smartsheet.addSheetRows = async (_u, _s, payloads) => {
    addCalls++;
    const inserted = payloads.map((p) => {
      const cells: Record<string, any> = {};
      for (const c of p.cells) {
        cells[String(c.columnId)] = { value: c.value, objectValue: c.objectValue };
      }
      const newRow = { id: String(nextId++), cells };
      rows.push(newRow);
      return newRow;
    });
    return inserted;
  };
  syncDependencies.smartsheet.deleteSheetRows = async (_u, _s, ids) => {
    deleteCalls++;
    for (const id of ids) {
      const idx = rows.findIndex((r) => String(r.id) === id);
      if (idx >= 0) rows.splice(idx, 1);
    }
  };

  // 1. First sync: creates 3 Smartsheet child rows (Dec 2, Dec 9, Dec 16) and 3 GCal events
  const r1 = await fullSync('config');
  assert.equal(addCalls, 1);
  assert.equal(rows.length, 4); // parent + 3 occurrences
  assert.equal(r1.created, 3);
  assert.equal(events.filter((e) => e.status !== 'cancelled').length, 3);

  // Verify generated Smartsheet rows copied details EXCEPT endDate (104), recurring (107), recurringOcc (108), formula (109), system (110)
  const childRows = rows.filter((r) => r.id !== '5001');
  assert.deepEqual(childRows.map((r) => r.cells['102'].value), ['2026-12-02', '2026-12-09', '2026-12-16']);
  for (const child of childRows) {
    assert.equal(child.cells['101'].value, 'High School Service');
    assert.equal(child.cells['103'].value, '7:00 PM');
    assert.equal(child.cells['105'].value, '8:30 PM');
    assert.equal(child.cells['106'].value, 'SB all areas');
    assert.equal(child.cells['104'], undefined, 'endDate must be omitted on generated Smartsheet row');
    assert.equal(child.cells['107'], undefined, 'recurring checkbox must be omitted on generated Smartsheet row');
    assert.equal(child.cells['108'], undefined, 'recurringOccurrence must be omitted on generated Smartsheet row');
    assert.equal(child.cells['109'], undefined, 'formula columns must be omitted');
    assert.equal(child.cells['110'], undefined, 'system columns must be omitted');
  }

  // 2. Second sync: idempotent — 0 Smartsheet writes, 0 GCal writes
  const r2 = await fullSync('config');
  assert.equal(addCalls, 1);
  assert.equal(deleteCalls, 0);
  assert.equal(r2.created, 0);
  assert.equal(r2.updated, 0);
  assert.equal(r2.deleted, 0);

  // 3. User deletes one generated child row manually (Dec 9) -> NOT recreated on next sync, and GCal event is removed
  const dec9Idx = rows.findIndex((r) => r.cells['102']?.value === '2026-12-09');
  rows.splice(dec9Idx, 1);
  const r3 = await fullSync('config');
  assert.equal(addCalls, 1, 'Manually deleted occurrence must not be re-added while recurring row unchanged');
  assert.equal(r3.deleted, 1);
  assert.equal(events.filter((e) => e.status !== 'cancelled').length, 2);

  // 4. User changes day of week to Friday -> old generated rows deleted, new Friday rows (Dec 4, Dec 11) inserted
  parentRow.cells['108'].value = 'Friday';
  const r4 = await fullSync('config');
  assert.equal(addCalls, 2);
  assert.equal(deleteCalls, 1);
  const fridayChildren = rows.filter((r) => r.id !== '5001');
  assert.deepEqual(fridayChildren.map((r) => r.cells['102'].value), ['2026-12-04', '2026-12-11']);
  assert.equal(r4.created, 2);
  assert.equal(r4.deleted, 2);
});
