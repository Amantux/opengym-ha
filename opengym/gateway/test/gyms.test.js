// GET /ha/v1/profiles/{id}/gyms and POST .../gym with upstream's real gym functions
// (UPSTREAM_SRC=<checkout root>, or /opt/opengym-mcp inside the image) against a fake api.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadGymLib } from '../src/gyms.js';
import { json, request, startFakeApi, startFakeInternal, startGateway, tmpDir, TOKEN } from './helpers/servers.js';

const LIB_DIR = path.join(process.env.UPSTREAM_SRC || '/opt/opengym-mcp', 'frontend/src/lib');
const skip = !fs.existsSync(LIB_DIR) && `no upstream source at ${LIB_DIR} (set UPSTREAM_SRC)`;
const lib = skip ? null : await loadGymLib(LIB_DIR);

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const track = x => { cleanups.push(x.close); return x; };
const clone = x => JSON.parse(JSON.stringify(x));

const NOW = Date.parse('2026-12-01T10:00:00Z');
// Two gyms. Home is active: the top-level lists are its working copy (newer than its own
// entry, as after an edit by an app from before gyms had lists). Big gym keeps its own.
const DOC = {
  unit: 'kg', _rev: 4, _wid: 'w4', _ts: 100, equipFilterOn: true, activeEquipId: 'eqHome', invGym: 'eqHome',
  equipProfiles: [
    { id: 'eqHome', name: 'Home', equipment: ['dumbbell', 'bench'], accV: 3, plates: {}, dumbbells: {}, stackWeights: {} },
    {
      id: 'eqBig', name: 'Big Gym', equipment: ['barbell', 'leverage machine'], accV: 3, machines: ['leg-press'], kit: ['Sled'], barDefaults: {},
      plates: { kg: { 20: 4, 10: 2, 5: 0, _ts: 50 } }, dumbbells: { kg: { weights: [30, 10, 20], _ts: 50 } },
      stackWeights: { cust1: { unit: 'kg', weights: [5, 12], _ts: 50 } },
    },
  ],
  plates: { kg: { 2.5: 1, _ts: 60 } }, dumbbells: {}, barDefaults: { kg: { 'olympic barbell': 15 } }, stackWeights: {},
  customEx: [{ id: 'cust1', n: 'My cable thing' }], workouts: [], routines: [], edited: {},
};

async function setup(doc = DOC, { interfere } = {}) {
  let stored = doc === null ? null : clone(doc);
  let puts = 0;
  const api = track(await startFakeApi({
    'GET /api/data': async () => [200, { state: stored, rev: stored?._rev || 0 }],
    'PUT /api/data': async (req, body) => {
      puts += 1;
      if (interfere) stored = interfere(puts, stored);
      if (body.baseRev !== stored._rev || body.baseWid !== stored._wid) return [409, { error: 'conflict', rev: stored._rev, state: stored }];
      stored = { ...body.state, _rev: stored._rev + 1, _wid: `w${stored._rev + 1}` };
      return [200, { ok: true, rev: stored._rev, wid: stored._wid }];
    },
  }));
  const internal = track(await startFakeInternal({
    'GET /internal/users': async () => [200, { users: [{ id: 'alex', name: 'Alex', admin: true, disabled: false }, { id: 'off', name: 'Off', disabled: true }] }],
    'POST /internal/session': async body => (body.uid === 'alex' ? [200, { token: 'tok-alex' }] : [404, { error: 'unknown profile' }]),
  }));
  const dataDir = tmpDir('gw-gyms-');
  if (doc !== null) fs.writeFileSync(path.join(dataDir, 'state-alex.json'), JSON.stringify(doc));
  const gw = track(await startGateway({ socketPath: internal.socketPath, now: () => NOW, gymLib: async () => lib, config: { apiUrl: api.url, dataDir } }));
  const auth = [['Authorization', `Bearer ${TOKEN}`], ['Content-Type', 'application/json']];
  return {
    api, gw, state: () => stored, puts: () => puts,
    gyms: (id = 'alex', headers = auth) => request(gw.url, { path: `/ha/v1/profiles/${id}/gyms`, headers }),
    set: (body, id = 'alex') => request(gw.url, { method: 'POST', path: `/ha/v1/profiles/${id}/gym`, headers: auth, body: JSON.stringify(body) }),
  };
}

test('gyms: each gym\'s own lists, the working copy for the gym it belongs to', { skip }, async () => {
  const { gyms, api } = await setup();
  const r = await gyms();
  assert.equal(r.status, 200);
  const out = json(r);
  assert.deepEqual([out.profile_id, out.unit, out.active_gym_id, out.equip_filter_on], ['alex', 'kg', 'eqHome', true]);
  const [home, big] = out.gyms;
  assert.deepEqual(home, {
    id: 'eqHome', name: 'Home', active: true, equipment: ['dumbbell', 'bench'], machines: [], kit: [],
    plates: [{ weight: 2.5, pairs: 1 }], dumbbells: null, no_dumbbells: false, bars: { 'olympic barbell': 15 }, stack_weights: [],
  });
  assert.deepEqual(big.plates, [{ weight: 20, pairs: 4 }, { weight: 10, pairs: 2 }]);
  assert.deepEqual(big.dumbbells, [10, 20, 30]);
  assert.deepEqual(big.machines, ['leg-press']);
  assert.deepEqual(big.kit, ['Sled']);
  assert.deepEqual(big.bars, {});
  assert.deepEqual(big.stack_weights, [{ exercise_id: 'cust1', exercise: 'My cable thing', unit: 'kg', weights: [5, 12] }]);
  assert.equal(api.calls.length, 0, 'read from disk: no pull is recorded');
});

test('gyms: needs the token; unknown and disabled profiles are 404; never synced has none', { skip }, async () => {
  const s = await setup(null);
  assert.equal((await s.gyms('alex', [])).status, 401);
  assert.equal((await s.gyms('nobody')).status, 404);
  assert.equal((await s.gyms('off')).status, 404);
  assert.deepEqual(json(await s.gyms()).gyms, []);
  assert.equal((await s.set({ gym: 'Home' })).status, 404);
  assert.equal(s.puts(), 0);
});

test('switching loads the gym\'s lists, hands the old ones back, and stamps like the app', { skip }, async () => {
  const s = await setup();
  const r = await s.set({ gym: '  big gym ' });
  assert.equal(r.status, 200);
  assert.deepEqual(json(r), { profile_id: 'alex', changed: true, active_gym: { id: 'eqBig', name: 'Big Gym' }, equip_filter_on: true, rev: 5 });
  const put = s.api.calls.find(c => c.key === 'PUT /api/data').body;
  assert.deepEqual([put.stamped, put.baseRev, put.baseWid], [true, 4, 'w4']);
  const S = s.state();
  assert.deepEqual([S.activeEquipId, S.invGym], ['eqBig', 'eqBig']);
  assert.deepEqual([S.plates.kg[20], S.plates.kg[10]], [4, 2]);
  assert.deepEqual(S.dumbbells.kg.weights, [30, 10, 20]);
  assert.equal('barDefaults' in S, false, 'Big Gym has the built-in bars');
  const home = S.equipProfiles[0];
  assert.equal(home.plates.kg[2.5], 1, 'the working copy went back to Home');
  assert.deepEqual(home.barDefaults, { kg: { 'olympic barbell': 15 } });
  assert.equal(S._ts, NOW);
  assert.equal(S.edited.activeEquipId, NOW);
  assert.equal(S.edited.invGym, NOW);
  assert.equal(home._ts, NOW, 'a changed profile entry is stamped');

  // And back: Home gets its own again.
  assert.equal((await s.set({ gym: 'eqHome' })).status, 200);
  assert.equal(s.state().plates.kg[2.5], 1);
  assert.deepEqual(s.state().barDefaults, { kg: { 'olympic barbell': 15 } });
});

test('the active gym again writes nothing', { skip }, async () => {
  const s = await setup();
  const r = await s.set({ gym: 'HOME' });
  assert.deepEqual([r.status, json(r).changed, json(r).rev], [200, false, 4]);
  assert.equal(s.puts(), 0);
});

test('an unknown gym is a 404 listing the gyms; a bad body is a 400', { skip }, async () => {
  const s = await setup();
  const r = await s.set({ gym: 'Office' });
  assert.equal(r.status, 404);
  assert.deepEqual(json(r).gyms, ['Home', 'Big Gym']);
  assert.match(json(r).error, /Home, Big Gym/);
  for (const bad of [{}, { gym: 3 }, { gym: ' ' }, null]) assert.equal((await s.set(bad)).status, 400);
  assert.equal((await s.set({ gym: 'Home' }, 'nobody')).status, 404);
  assert.equal(s.puts(), 0);
});

test('a write from another device in between: the switch is applied onto it', { skip }, async () => {
  const s = await setup(DOC, { interfere: (n, S) => (n === 1 ? { ...S, restSec: 123, _rev: S._rev + 1, _wid: 'other' } : S) });
  assert.equal((await s.set({ gym: 'Big Gym' })).status, 200);
  assert.equal(s.puts(), 2);
  assert.deepEqual([s.state().restSec, s.state().activeEquipId], [123, 'eqBig']);
});

test('a gym release the gateway cannot load is a 502, not a crash', async () => {
  await assert.rejects(loadGymLib(tmpDir()), /no gym-inventory/);
  const gw = track(await startGateway({ gymLib: async () => null }));
  const r = await request(gw.url, { path: '/ha/v1/profiles/alex/gyms', headers: [['Authorization', `Bearer ${TOKEN}`]] });
  assert.equal(r.status, 502);
});
