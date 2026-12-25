// GET /ha/v1/calendar: upstream's own day rules (api/integrations/calendar.js, imported from
// UPSTREAM_API_DIR as production does), the feed's window, finished workouts only with the
// person's own feed opt-in, range validation and the 404s.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { calendarEvents, loadCalendarLib, MAX_SPAN_DAYS, parseRange } from '../src/calendar.js';
import { request, startFakeApi, startFakeInternal, startGateway, tmpDir, TOKEN } from './helpers/servers.js';

const UPSTREAM_API_DIR = process.env.UPSTREAM_API_DIR || '/app';
const lib = await loadCalendarLib(UPSTREAM_API_DIR);

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

// 2026-10-22 is a Thursday; noon UTC.
const NOW = Date.parse('2026-10-22T12:00:00Z');
const DOC = {
  reminder: { tz: 'UTC' },
  routines: [
    { id: 'push', name: 'Push', ex: [{ id: 'own-1' }, { id: 'bench-press' }] },
    { id: 'pull', name: 'Pull', ex: [] },
    { id: 'legs', name: 'Legs', ex: [] },
  ],
  customEx: [{ id: 'own-1', n: 'My curl' }],
  // Monday push, Thursday pull + legs (combined), Saturday push.
  week: { 1: ['push'], 4: ['pull', 'legs'], 6: 'push' },
  // Friday overridden to rest, next Monday overridden to legs.
  dayPlan: { '2026-10-23': 'rest', '2026-10-26': 'legs' },
  workouts: [
    { id: 'w1', name: 'Push', d: '2026-10-19', start: Date.parse('2026-10-19T17:00:00Z'), end: Date.parse('2026-10-19T17:50:00Z'),
      entries: [{ id: 'own-1', sets: [{ done: true }, { done: false }, { sides: { L: { done: true } } }] }] },
    { id: 'w-bad', d: 'not a date', start: 'x' },
    'garbage',
  ],
};

// The integration (calendar.py _EVENTS_BEFORE/_EVENTS_AHEAD) only asks for days inside these;
// an upstream release that widens them has to widen those too.
test('upstream windows are the ones calendar.py mirrors', () => {
  assert.deepEqual([lib.pastDays, lib.aheadDays, lib.doneDays], [7, 56, 90]);
});

test('planned days follow upstream: weekday plan, combined routines, rest override, routine override; a done day shows the workout', () => {
  const out = calendarEvents(DOC, { start: '2026-10-19', end: '2026-10-26', now: NOW, envTz: '', lib, done: true });
  assert.equal(out.today, '2026-10-22');
  assert.equal(out.time_zone, 'UTC');
  const brief = out.events.map(e => `${e.date} ${e.kind} ${e.routine_id || e.id}`);
  assert.deepEqual(brief, [
    '2026-10-19 done w1', // Monday's planned push is replaced by the workout (a past day)
    '2026-10-22 planned pull',
    '2026-10-22 planned legs',
    '2026-10-24 planned push',
    '2026-10-26 planned legs', // the override beats Monday's push
  ]);
  const done = out.events[0];
  assert.deepEqual(done, {
    kind: 'done', id: 'w1', date: '2026-10-19', start: '2026-10-19T17:00:00.000Z', end: '2026-10-19T17:50:00.000Z',
    name: 'Push', sets: 2, exercises: ['My curl'],
  });
  const push = out.events.find(e => e.routine_id === 'push');
  assert.equal(push.routine_name, 'Push');
  assert.equal(push.exercises[0], 'My curl');
  assert.equal(push.exercises.length, 2);
});

test('without the person\'s feed opt-in: no finished workouts at all, and a trained day keeps its plan', () => {
  for (const done of [false, undefined, 'yes', 1]) {
    const out = calendarEvents(DOC, { start: '2026-10-19', end: '2026-10-26', now: NOW, envTz: '', lib, done });
    assert.equal(out.finished_workouts, false);
    assert.deepEqual(out.events.filter(e => e.kind === 'done'), [], String(done));
    assert.deepEqual(out.events.map(e => `${e.date} ${e.routine_id}`).slice(0, 1), ['2026-10-19 push'], String(done));
  }
});

test('with the opt-in: only the last DONE_DAYS of workouts, as upstream\'s feed', () => {
  const at = days => NOW - days * 86_400_000;
  const S = { ...DOC, workouts: [
    { id: 'recent', start: at(lib.doneDays - 1), end: at(lib.doneDays - 1) + 3_600_000, entries: [] },
    { id: 'old', start: at(lib.doneDays + 2), end: at(lib.doneDays + 2) + 3_600_000, entries: [] },
    { id: 'future', start: at(-3), end: at(-3) + 3_600_000, entries: [] },
  ] };
  const out = calendarEvents(S, { start: '2026-01-01', end: '2026-12-31', now: NOW, envTz: '', lib, done: true });
  assert.equal(out.finished_workouts, true);
  assert.deepEqual(out.events.filter(e => e.kind === 'done').map(e => e.id), ['recent']);
});

test('a record whose id or name cannot be a string is skipped, never a throw', () => {
  const bad = { toString: 1 };
  const S = {
    ...DOC,
    customEx: [{ id: bad, n: 'x' }, { id: 'own-1', n: 'My curl' }, { id: 'own-2', n: bad }],
    routines: [
      { id: 'push', name: 'Push', ex: [{ id: bad }, { id: 'own-1' }, { id: 'own-2' }] },
      { id: bad, name: 'Bad' },
      { id: 'pull', name: 'Pull', ex: [] },
      { id: 'legs', name: 'Legs', ex: [] },
    ],
    workouts: [{ ...DOC.workouts[0], id: bad, entries: [{ id: bad, sets: [] }, { id: 'own-1', sets: [] }] }],
  };
  const out = calendarEvents(S, { start: '2026-10-19', end: '2026-10-26', now: NOW, envTz: '', lib, done: true });
  assert.deepEqual(out.events.find(e => e.kind === 'done').exercises, ['My curl']);
  assert.deepEqual(out.events.find(e => e.routine_id === 'push').exercises, ['My curl']);
  assert.deepEqual(out.events.map(e => e.routine_id || e.kind), ['done', 'pull', 'legs', 'push', 'legs']);
});

test('planned days stay inside the feed window (PAST_DAYS before today, AHEAD_DAYS after)', () => {
  const out = calendarEvents(DOC, { start: '2026-09-01', end: '2026-12-29', now: NOW, envTz: '', lib });
  const planned = out.events.filter(e => e.kind === 'planned').map(e => e.date);
  assert.ok(planned.length > 0);
  const first = new Date(NOW - lib.pastDays * 86_400_000).toISOString().slice(0, 10);
  const last = new Date(NOW + lib.aheadDays * 86_400_000).toISOString().slice(0, 10);
  assert.ok(planned.every(d => d >= first && d <= last), `${planned[0]}..${planned.at(-1)}`);
});

test('no document, or a malformed one, is an empty calendar, never a throw', () => {
  for (const S of [null, {}, { routines: 'x', week: 5, workouts: {}, dayPlan: [] }, { routines: [null, 1], week: { 4: [null, {}] } }]) {
    const out = calendarEvents(S, { start: '2026-10-19', end: '2026-10-26', now: NOW, envTz: '', lib });
    assert.deepEqual(out.events, [], JSON.stringify(S));
  }
});

test('the range: dates only, end not before start, span cut at MAX_SPAN_DAYS', () => {
  const p = q => parseRange(new URLSearchParams(q));
  assert.ok(p('start=2026-10-01').error);
  assert.ok(p('start=2026-02-30&end=2026-03-01').error);
  assert.ok(p('start=2026-10-02&end=2026-10-01').error);
  assert.deepEqual(p('start=2026-10-01&end=2026-10-01'), { start: '2026-10-01', end: '2026-10-01' });
  const long = p('start=2026-01-01&end=2027-12-31');
  assert.equal(long.start, '2026-01-01');
  assert.equal((Date.parse(long.end) - Date.parse(long.start)) / 86_400_000 + 1, MAX_SPAN_DAYS);
});

test('the route: Bearer, 400 on a bad range, 404 for an unknown or disabled profile, 200 with events', async () => {
  const dataDir = tmpDir('gw-cal-');
  fs.writeFileSync(path.join(dataDir, 'state-alex.json'), JSON.stringify(DOC));
  const internal = await startFakeInternal({
    'GET /internal/users': async () => [200, { users: [{ id: 'alex', name: 'Alex' }, { id: 'off', name: 'Off', disabled: true }] }],
  });
  cleanups.push(internal.close);
  const gw = await startGateway({ socketPath: internal.socketPath, config: { dataDir }, calendarLib: async () => lib, now: () => NOW });
  cleanups.push(gw.close);
  const auth = [['Authorization', `Bearer ${TOKEN}`]];
  const get = (q, headers = auth) => request(gw.url, { path: `/ha/v1/calendar?${q}`, headers });

  assert.equal((await get('profile=alex&start=2026-10-19&end=2026-10-26', [])).status, 401);
  assert.equal((await get('profile=alex&start=bad&end=2026-10-26')).status, 400);
  assert.equal((await get('profile=nobody&start=2026-10-19&end=2026-10-26')).status, 404);
  assert.equal((await get('profile=off&start=2026-10-19&end=2026-10-26')).status, 404);
  const r = await get('profile=alex&start=2026-10-22&end=2026-10-22');
  assert.equal(r.status, 200);
  const body = JSON.parse(r.body.toString());
  assert.equal(body.profile_id, 'alex');
  assert.deepEqual(body.events.map(e => e.routine_id), ['pull', 'legs']);
});

test('the route: 502 with a fixed message when upstream calendar rules cannot be loaded', async () => {
  const internal = await startFakeInternal({ 'GET /internal/users': async () => [200, { users: [{ id: 'alex' }] }] });
  cleanups.push(internal.close);
  const gw = await startGateway({ socketPath: internal.socketPath, calendarLib: async () => null });
  cleanups.push(gw.close);
  const r = await request(gw.url, { path: '/ha/v1/calendar?profile=alex&start=2026-10-22&end=2026-10-22', headers: [['Authorization', `Bearer ${TOKEN}`]] });
  assert.equal(r.status, 502);
});

test('the route: finished workouts follow the person\'s own feed switch, asked as that person; anything unclear hides them', async () => {
  const dataDir = tmpDir('gw-cal-');
  fs.writeFileSync(path.join(dataDir, 'state-alex.json'), JSON.stringify(DOC));
  let feed = { on: false };
  const api = await startFakeApi({ 'GET /api/calendar': async req => (req.headers.authorization === 'Bearer s-alex' ? [200, feed] : [401, {}]) });
  cleanups.push(api.close);
  let session = async b => [200, { token: `s-${b.uid}` }];
  const internal = await startFakeInternal({
    'GET /internal/users': async () => [200, { users: [{ id: 'alex', name: 'Alex' }] }],
    'POST /internal/session': async b => session(b),
  });
  cleanups.push(internal.close);
  const start = async apiUrl => {
    const gw = await startGateway({ socketPath: internal.socketPath, config: { dataDir, apiUrl }, calendarLib: async () => lib, now: () => NOW });
    cleanups.push(gw.close);
    return gw;
  };
  const kinds = async gw => {
    const r = await request(gw.url, { path: '/ha/v1/calendar?profile=alex&start=2026-10-19&end=2026-10-19', headers: [['Authorization', `Bearer ${TOKEN}`]] });
    assert.equal(r.status, 200);
    return JSON.parse(r.body.toString()).events.map(e => e.kind);
  };
  const gw = await start(api.url);

  assert.deepEqual(await kinds(gw), ['planned']); // feed off: Monday's plan, not the workout
  feed = { on: true, done: false };
  assert.deepEqual(await kinds(gw), ['planned']); // feed on, workouts not included
  feed = { on: true, done: 'true' };
  assert.deepEqual(await kinds(gw), ['planned']); // not a clear yes
  feed = { on: false, done: true };
  assert.deepEqual(await kinds(gw), ['planned']); // workouts included, but the feed is off
  feed = { on: true, done: true };
  assert.deepEqual(await kinds(gw), ['done']);
  assert.ok(api.calls.every(c => c.headers.authorization === 'Bearer s-alex'));

  session = async () => [404, { error: 'unknown profile' }];
  assert.deepEqual(await kinds(gw), ['planned']); // no session for the person
  session = async b => [200, { token: `s-${b.uid}` }];
  assert.deepEqual(await kinds(await start('http://127.0.0.1:9')), ['planned']); // openGym not answering
});

test('the route: the feed is asked as the REQUESTED profile, never another one', async () => {
  const dataDir = tmpDir('gw-cal-');
  fs.writeFileSync(path.join(dataDir, 'state-alex.json'), JSON.stringify(DOC));
  fs.writeFileSync(path.join(dataDir, 'state-sam.json'), JSON.stringify(DOC));
  const feeds = { 'Bearer s-alex': { on: false }, 'Bearer s-sam': { on: true, done: true } };
  const api = await startFakeApi({ 'GET /api/calendar': async req => (feeds[req.headers.authorization] ? [200, feeds[req.headers.authorization]] : [401, {}]) });
  cleanups.push(api.close);
  const minted = [];
  const internal = await startFakeInternal({
    'GET /internal/users': async () => [200, { users: [{ id: 'alex', name: 'Alex' }, { id: 'sam', name: 'Sam' }] }],
    'POST /internal/session': async b => { minted.push(b.uid); return [200, { token: `s-${b.uid}` }]; },
  });
  cleanups.push(internal.close);
  const gw = await startGateway({ socketPath: internal.socketPath, config: { dataDir, apiUrl: api.url }, calendarLib: async () => lib, now: () => NOW });
  cleanups.push(gw.close);
  const kinds = async profile => {
    const r = await request(gw.url, { path: `/ha/v1/calendar?profile=${profile}&start=2026-10-19&end=2026-10-19`, headers: [['Authorization', `Bearer ${TOKEN}`]] });
    assert.equal(r.status, 200);
    return JSON.parse(r.body.toString()).events.map(e => e.kind);
  };

  assert.deepEqual(await kinds('sam'), ['done']); // Sam shares workouts
  assert.deepEqual(await kinds('alex'), ['planned']); // Alex does not, whoever asked before
  assert.deepEqual(minted, ['sam', 'alex']);
});
