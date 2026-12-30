// GET /ha/v1/calendar: a profile's planned sessions and, when the person shares them, finished
// workouts as JSON events, for the integration's calendar entity (contract §7, GET /ha/v1/calendar).
//
// What a day holds is not ours to decide: upstream's own calendar feed (api/integrations/
// calendar.js, the ICS address in Settings → Integrations) has `dayRoutines`, the reminder's rule
// with the feed's extras (combined weekday routines, several routines picked for one date, a
// floating coach-week session having no day of its own past today). It is imported from the api
// tree the image ships, like summary.js's effectiveRoutineId, so the two calendars cannot drift.
// Planned days are the feed's window: PAST_DAYS before today to AHEAD_DAYS after it.
//
// Finished workouts are private by default, as upstream has them: its feed lists them only when
// the person turned the feed on with "include finished workouts" (the feed token's
// `workouts: 'view'` scope, server.js GET /api/calendar/{token}.ics), and only for DONE_DAYS back.
// Every Home Assistant user can see every profile's calendar entity, so this follows the
// person's own switch, read through upstream's own GET /api/calendar as that person
// (feedSharesWorkouts below), never from db.json. Off, unknown or unreadable: no finished
// workouts, and a past day keeps its plan. On: the workouts of the last DONE_DAYS, and a day up to
// today that has one shows it instead of the plan, as the feed does. The document is cut to the
// feed token's scopes (upstream tokens.js scopedState) before any rule reads it, as the feed's is.
//
// Read from disk like the summary (GET /api/data would record a sync). A document on disk answers
// to nobody: every record is read defensively, so a malformed one is skipped, never a 500.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApiUnavailable, callApi } from './api.js';
import { InternalUnavailable } from './internal.js';
import { addDays, dayIn, isCalendarDay, profileTimeZone, workoutDay } from './summary.js';

/** The longest range one request may ask for, in days (the end is clamped to it). */
export const MAX_SPAN_DAYS = 120;
// Upstream's own caps (calendar.js NAME_MAX and the 40 exercises it lists per routine/workout).
const NAME_MAX = 80;
const EX_MAX = 40;
// A range of 120 days with a crafted document must still be a bounded answer.
const MAX_EVENTS = 1000;

export const CALENDAR_UNAVAILABLE = { error: 'the calendar is unavailable in this openGym version' };

const isRecord = x => !!x && typeof x === 'object' && !Array.isArray(x);
const records = v => (Array.isArray(v) ? v.filter(isRecord) : []);
const num = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const text = (v, fallback = null) => (typeof v === 'string' && v.trim() ? v.slice(0, NAME_MAX) : fallback);
// String(x) of a record's field, or null when it cannot be one ({toString: 1} throws).
const key = v => { try { return String(v); } catch { return null; } };
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);

/**
 * Upstream's calendar rules from the api tree (`dir`, /app in the image). Throws when a release
 * moved them; server.js turns that into a 502 for this one route, not a broken add-on.
 */
export async function loadCalendarLib(dir) {
  async function load(rel, wanted) {
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) throw new Error(`${dir} has no ${rel}`);
    const mod = await import(pathToFileURL(file).href);
    for (const k of wanted) if (mod[k] === undefined) throw new Error(`${file} has no ${k} export`);
    return mod;
  }
  const cal = await load('integrations/calendar.js', ['dayRoutines', 'PAST_DAYS', 'AHEAD_DAYS', 'DONE_DAYS']);
  const lib = await load('coach/core/library.js', ['libraryName']);
  const tok = await load('tokens.js', ['scopedState']);
  if (typeof cal.dayRoutines !== 'function' || typeof lib.libraryName !== 'function' || typeof tok.scopedState !== 'function') throw new Error(`${dir} calendar exports are not functions`);
  const days = ['PAST_DAYS', 'AHEAD_DAYS', 'DONE_DAYS'].map(k => Number(cal[k]));
  if (!days.every(n => Number.isInteger(n) && n >= 0)) throw new Error(`${dir} calendar windows are not day counts`);
  const [pastDays, aheadDays, doneDays] = days;
  return { dayRoutines: cal.dayRoutines, pastDays, aheadDays, doneDays, libraryName: lib.libraryName, scopedState: tok.scopedState };
}

/**
 * The requested range from the query string: { start, end } (both inclusive, YYYY-MM-DD), or
 * { error } for a 400. A range longer than MAX_SPAN_DAYS is cut at that many days.
 */
export function parseRange(params) {
  const start = params.get('start');
  const end = params.get('end');
  if (!isCalendarDay(start) || !isCalendarDay(end)) return { error: 'start and end must be dates (YYYY-MM-DD)' };
  if (end < start) return { error: 'end is before start' };
  const span = daysBetween(start, end) + 1;
  return { start, end: span > MAX_SPAN_DAYS ? addDays(start, MAX_SPAN_DAYS - 1) : end };
}

// Upstream calendar.js exerciseNames: the person's own exercise with that id, then the
// catalogue's, then the id; the own ones read into a Map once.
function exerciseNames(S, libraryName) {
  const own = new Map();
  for (const c of records(S.customEx)) { const k = key(c.id); if (k !== null && !own.has(k)) own.set(k, c); }
  // null for an id (or a stored name) that is no string: the caller skips that exercise.
  return id => {
    const k = key(id);
    if (k === null) return null;
    const c = own.get(k);
    let lib = null;
    try { lib = libraryName(k); } catch { /* not in the catalogue */ }
    const n = key(c?.n || c?.name || lib || k);
    return n === null ? null : n.slice(0, NAME_MAX);
  };
}

// Upstream calendar.js: a set counts when it (or either side of it) is done.
const exerciseList = (list, name) => records(list).slice(0, EX_MAX).map(e => name(e.id)).filter(n => n !== null);
const doneSets = w => records(w.entries).reduce((a, e) => a + records(e.sets).filter(s => s.done === true || s.sides?.L?.done || s.sides?.R?.done).length, 0);

/**
 * Whether profile `uid` has its own calendar feed on with finished workouts included: upstream's
 * GET /api/calendar ({ on, done }, server.js calView) asked as that person, with a session from
 * the internal socket like every write the integration makes. calView already applies upstream's
 * own rules (a revoked or expired feed token, "sign out everywhere"). Anything but a clear yes
 * (no session, openGym not answering, another shape) is false: workouts stay private.
 */
export async function feedSharesWorkouts({ internal, apiUrl, uid, timeoutMs = 5_000 }) {
  try {
    const token = await internal.session(uid);
    if (!token) return false;
    const { status, json } = await callApi(apiUrl, 'GET', '/api/calendar', { token, timeoutMs });
    return status === 200 && isRecord(json) && json.on === true && json.done === true;
  } catch (err) {
    if (err instanceof ApiUnavailable || err instanceof InternalUnavailable) return false;
    throw err;
  }
}

/**
 * The events of document `S` (null: no state file yet) between `start` and `end` (inclusive
 * dates). `done`: feedSharesWorkouts(), whether finished workouts are listed. `lib`:
 * loadCalendarLib(). Never throws on a malformed document.
 */
export function calendarEvents(S, { start, end, now, envTz, lib, done = false }) {
  const tz = profileTimeZone(S, envTz);
  const today = dayIn(now, tz);
  const out = { time_zone: tz, today, start, end, finished_workouts: done === true, events: [] };
  if (!isRecord(S)) return out;
  const events = out.events;
  // The feed's view of the document: what its token's scopes let it read (server.js).
  let doc;
  try { doc = lib.scopedState(S, { plans: 'view', workouts: done === true ? 'view' : 'off' }); } catch { return out; }
  if (!isRecord(doc)) return out;
  const name = exerciseNames(doc, lib.libraryName);

  const doneDays = new Set();
  // Upstream's feed: only workouts from DONE_DAYS back to a day ahead, and nothing without the opt-in.
  const since = now - lib.doneDays * 86_400_000;
  for (const w of done === true ? records(doc.workouts) : []) {
    if (events.length >= MAX_EVENTS) break;
    try {
      const day = workoutDay(w, tz);
      if (!day) continue;
      const at = num(w.end) || num(w.start);
      const when = at || Date.parse(day + 'T12:00:00Z');
      if (when < since || when > now + 86_400_000) continue;
      // A workout the feed lists marks its day as done, in the requested range or not.
      doneDays.add(day);
      if (day < start || day > end) continue;
      if (!at) continue; // a timed event needs a time; a date-only record has none
      const begin = num(w.start) || at;
      const finish = num(w.end) > begin ? num(w.end) : begin + 3_600_000;
      events.push({
        kind: 'done',
        id: typeof w.id === 'string' || typeof w.id === 'number' ? String(w.id).slice(0, 60) : null,
        date: day,
        start: new Date(begin).toISOString(),
        end: new Date(finish).toISOString(),
        name: text(w.name),
        sets: doneSets(w),
        exercises: exerciseList(w.entries, name),
      });
    } catch { /* a malformed workout is skipped */ }
  }

  const routines = new Map(records(doc.routines).map(r => [r.id, r]));
  const planNames = new Map();
  // The feed's window, cut to the requested range.
  const from = [start, addDays(today, -lib.pastDays)].sort()[1];
  const to = [end, addDays(today, lib.aheadDays)].sort()[0];
  for (let iso = from; iso <= to && events.length < MAX_EVENTS; iso = addDays(iso, 1)) {
    if (iso <= today && doneDays.has(iso)) continue;
    let ids;
    try { ids = lib.dayRoutines(doc, iso, today); } catch { continue; }
    for (const id of Array.isArray(ids) ? ids : []) {
      if (events.length >= MAX_EVENTS) break;
      try {
        const r = routines.get(id);
        const rid = key(id);
        if (!r || rid === null) continue;
        if (!planNames.has(r)) planNames.set(r, exerciseList(r.ex, name));
        events.push({
          kind: 'planned',
          date: iso,
          routine_id: rid.slice(0, 60),
          routine_name: text(r.name),
          exercises: planNames.get(r),
        });
      } catch { /* a malformed routine is skipped */ }
    }
  }
  // Day order, then a workout's start; planned (all-day) events first on their day.
  const sortKey = e => `${e.date} ${e.kind === 'planned' ? '0' : '1' + e.start}`;
  events.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
  return out;
}
