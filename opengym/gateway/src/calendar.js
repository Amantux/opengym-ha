// GET /ha/v1/calendar: a profile's planned sessions and finished workouts as JSON events, for
// the integration's calendar entity (contract §7, GET /ha/v1/calendar).
//
// What a day holds is not ours to decide: upstream's own calendar feed (api/integrations/
// calendar.js, the ICS address in Settings → Integrations) has `dayRoutines`, the reminder's rule
// with the feed's extras (combined weekday routines, several routines picked for one date, a
// floating coach-week session having no day of its own past today). It is imported from the api
// tree the image ships, like summary.js's effectiveRoutineId, so the two calendars cannot drift.
// The window rules are the feed's too: planned days from PAST_DAYS before today to AHEAD_DAYS
// after it, and a past day (or today) that has a finished workout shows the workout, not the plan.
//
// Read from disk like the summary (GET /api/data would record a sync). A document on disk answers
// to nobody: every record is read defensively, so a malformed one is skipped, never a 500.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
  const cal = await load('integrations/calendar.js', ['dayRoutines', 'PAST_DAYS', 'AHEAD_DAYS']);
  const lib = await load('coach/core/library.js', ['libraryName']);
  if (typeof cal.dayRoutines !== 'function' || typeof lib.libraryName !== 'function') throw new Error(`${dir} calendar exports are not functions`);
  return { dayRoutines: cal.dayRoutines, pastDays: Number(cal.PAST_DAYS), aheadDays: Number(cal.AHEAD_DAYS), libraryName: lib.libraryName };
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
  for (const c of records(S.customEx)) { const k = String(c.id); if (!own.has(k)) own.set(k, c); }
  return id => {
    const c = own.get(String(id));
    let lib = null;
    try { lib = libraryName(String(id)); } catch { /* not in the catalogue */ }
    return String(c?.n || c?.name || lib || id).slice(0, NAME_MAX);
  };
}

// Upstream calendar.js: a set counts when it (or either side of it) is done.
const doneSets = w => records(w.entries).reduce((a, e) => a + records(e.sets).filter(s => s.done === true || s.sides?.L?.done || s.sides?.R?.done).length, 0);

/**
 * The events of document `S` (null: no state file yet) between `start` and `end` (inclusive
 * dates). `lib`: loadCalendarLib(). Never throws on a malformed document.
 */
export function calendarEvents(S, { start, end, now, envTz, lib }) {
  const tz = profileTimeZone(S, envTz);
  const today = dayIn(now, tz);
  const out = { time_zone: tz, today, start, end, events: [] };
  if (!isRecord(S)) return out;
  const events = out.events;
  const name = exerciseNames(S, lib.libraryName);

  const doneDays = new Set();
  for (const w of records(S.workouts)) {
    if (events.length >= MAX_EVENTS) break;
    try {
      const day = workoutDay(w, tz);
      if (!day) continue;
      // Upstream's feed: a stored date marks its day as done, in range or not.
      doneDays.add(day);
      if (day < start || day > end) continue;
      const at = num(w.end) || num(w.start);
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
        exercises: records(w.entries).slice(0, EX_MAX).map(e => name(e.id)),
      });
    } catch { /* a malformed workout is skipped */ }
  }

  const routines = new Map(records(S.routines).map(r => [r.id, r]));
  const planNames = new Map();
  // The feed's window, cut to the requested range.
  const from = [start, addDays(today, -lib.pastDays)].sort()[1];
  const to = [end, addDays(today, lib.aheadDays)].sort()[0];
  for (let iso = from; iso <= to && events.length < MAX_EVENTS; iso = addDays(iso, 1)) {
    if (iso <= today && doneDays.has(iso)) continue;
    let ids;
    try { ids = lib.dayRoutines(S, iso, today); } catch { continue; }
    for (const id of Array.isArray(ids) ? ids : []) {
      const r = routines.get(id);
      if (!r || events.length >= MAX_EVENTS) continue;
      if (!planNames.has(r)) planNames.set(r, records(r.ex).slice(0, EX_MAX).map(e => name(e.id)));
      events.push({
        kind: 'planned',
        date: iso,
        routine_id: String(id).slice(0, 60),
        routine_name: text(r.name),
        exercises: planNames.get(r),
      });
    }
  }
  // Day order, then a workout's start; planned (all-day) events first on their day.
  const key = e => `${e.date} ${e.kind === 'planned' ? '0' : '1' + e.start}`;
  events.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return out;
}
