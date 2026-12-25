// GET /ha/v1/training: the long poll behind Home Assistant's "Workout in progress" (contract §7).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createInternalClient } from '../src/internal.js';
import { createTrainingWatch, trainingState } from '../src/training.js';
import { json, request, startFakeInternal, startGateway, TOKEN } from './helpers/servers.js';

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const track = x => { cleanups.push(x.close); return x; };
const auth = [['authorization', `Bearer ${TOKEN}`]];
const sleep = ms => new Promise(r => setTimeout(r, ms));

const STARTED = Date.UTC(2026, 11, 25, 17, 0, 0);

/** A gateway over a fake internal listener whose users a test can change. */
async function setup({ holdMs = 300, checkMs = 20, maxWaiters = 4 } = {}) {
  const box = {
    users: [
      { id: 'a', name: 'Alex', admin: true, disabled: false, ha: 'ha-a', live: null },
      { id: 'b', name: 'Sam', admin: false, disabled: false, ha: null, live: null },
      { id: 'c', name: 'Off', admin: false, disabled: true, ha: null, live: { startedAt: STARTED } },
    ],
    reply: null,
  };
  const fake = track(await startFakeInternal({ 'GET /internal/users': async () => box.reply || [200, { users: box.users }] }));
  const internal = createInternalClient({ socketPath: fake.socketPath });
  const watch = createTrainingWatch({ internal, holdMs, checkMs, maxWaiters });
  const gw = track(await startGateway({ internal, training: watch }));
  const get = (since, headers = auth) => request(gw.url, { path: since === undefined ? '/ha/v1/training' : `/ha/v1/training?since=${since}`, headers });
  return { box, fake, watch, gw, get };
}

test('without a cursor: the state at once, enabled profiles only, active and started_at only', async () => {
  const s = await setup();
  s.box.users[0].live = { startedAt: STARTED, routine: 'secret' };
  const res = await s.get();
  assert.equal(res.status, 200);
  const body = json(res);
  assert.match(body.cursor, /^[0-9a-f]{16}$/);
  assert.deepEqual(body.profiles, {
    a: { active: true, started_at: '2026-12-25T17:00:00.000Z' },
    b: { active: false, started_at: null },
  });
  // A stale cursor (say, from before a restart) is answered at once too.
  assert.deepEqual(json(await s.get('0000000000000000')), body);
  assert.equal(s.watch.waiting(), 0);
  assert.equal(s.watch.ticking(), false);
});

test('the cursor is the state itself: the same state, the same cursor', () => {
  const users = [{ id: 'b', live: null }, { id: 'a', live: { startedAt: STARTED } }];
  assert.equal(trainingState(users).cursor, trainingState([...users].reverse()).cursor);
  assert.notEqual(trainingState(users).cursor, trainingState([{ id: 'b', live: null }, { id: 'a', live: null }]).cursor);
});

test('a held request is answered as soon as the state changes', async () => {
  const s = await setup({ holdMs: 5_000 });
  const first = json(await s.get());
  const t0 = Date.now();
  const held = s.get(first.cursor);
  await sleep(60);
  assert.equal(s.watch.waiting(), 1);
  s.box.users[1].live = { startedAt: STARTED };
  const res = await held;
  assert.ok(Date.now() - t0 < 1_000, 'released by the change, not the hold');
  const body = json(res);
  assert.notEqual(body.cursor, first.cursor);
  assert.equal(body.profiles.b.active, true);
  assert.equal(s.watch.waiting(), 0);
  assert.equal(s.watch.ticking(), false, 'no timer once nobody waits');
});

test('nothing changes: answered after the hold with the same cursor', async () => {
  const s = await setup({ holdMs: 150 });
  const first = json(await s.get());
  const t0 = Date.now();
  const res = await s.get(first.cursor);
  assert.ok(Date.now() - t0 >= 140);
  assert.deepEqual(json(res), first);
  const reads = s.fake.calls.filter(c => c.key === 'GET /internal/users').length;
  await sleep(100);
  assert.equal(s.fake.calls.filter(c => c.key === 'GET /internal/users').length, reads, 'no reads while idle');
});

test('at most maxWaiters are held; the next one is answered at once', async () => {
  const s = await setup({ holdMs: 400, maxWaiters: 2 });
  const { cursor } = json(await s.get());
  const held = [s.get(cursor), s.get(cursor)];
  await sleep(60);
  assert.equal(s.watch.waiting(), 2);
  const t0 = Date.now();
  const extra = await s.get(cursor);
  assert.ok(Date.now() - t0 < 200);
  assert.equal(json(extra).cursor, cursor);
  await Promise.all(held);
});

test('a caller that goes away is forgotten, and the timer stops', async () => {
  const s = await setup({ holdMs: 5_000 });
  const { cursor } = json(await s.get());
  const u = new URL(s.gw.url);
  const req = http.request({ hostname: u.hostname, port: u.port, path: `/ha/v1/training?since=${cursor}`, headers: { authorization: `Bearer ${TOKEN}` } });
  req.on('error', () => {});
  req.end();
  await sleep(60);
  assert.equal(s.watch.waiting(), 1);
  assert.equal(s.watch.ticking(), true);
  req.destroy();
  await sleep(60);
  assert.equal(s.watch.waiting(), 0);
  assert.equal(s.watch.ticking(), false);
});

test('the integration token is required', async () => {
  const s = await setup();
  assert.equal((await s.get(undefined, [])).status, 401);
  assert.equal((await s.get(undefined, [['authorization', 'Bearer wrong']])).status, 401);
  assert.equal(s.fake.calls.length, 0);
});

test('a malformed internal reply is a 502, at once and for a held request', async () => {
  const s = await setup({ holdMs: 5_000 });
  const { cursor } = json(await s.get());
  const held = s.get(cursor);
  await sleep(60);
  s.box.reply = [200, { users: 'nope' }];
  const res = await held;
  assert.equal(res.status, 502);
  assert.deepEqual(json(res), { error: 'openGym is not responding' });
  assert.equal((await s.get()).status, 502);
  s.box.reply = [200, { users: [null, { id: 7 }, { id: 'a', live: 'yes' }] }];
  assert.deepEqual(json(await s.get()).profiles, { a: { active: false, started_at: null } });
});
