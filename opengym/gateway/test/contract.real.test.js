// Contract test against the REAL patched upstream api (skipped unless REAL_API_DIR is set).
//
//   REAL_API_DIR=/app node --test test/contract.real.test.js     (inside the built add-on image)
//
// REAL_API_DIR is an upstream api directory with the add-on's patch applied and node_modules
// installed. The api is spawned with its internal socket and the real gateway is driven in
// front of it, with UPSTREAM_WEB_URL pointed straight at the api (nginx only maps /api 1:1).
// What it proves, on every upstream bump: the session format the internal listener mints is
// one upstream's own /api/me accepts, HA users map to their own profiles, upstream's CSRF check
// still runs, and the integration's write lands through upstream's real sync route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { callApi } from '../src/api.js';
import { createAiConsent } from '../src/ai-consent.js';
import { createAssistant } from '../src/assistant.js';
import { createCoach } from '../src/coach.js';
import { createLlmBridge } from '../src/llm.js';
import { INGRESS_PEER } from '../src/gateway.js';
import { json, request, startGateway, tmpDir, quietLog, TOKEN } from './helpers/servers.js';
import { createInternalClient } from '../src/internal.js';

const REAL = process.env.REAL_API_DIR;
const latin1 = s => Buffer.from(s, 'utf8').toString('latin1');

function spawnApi(dataDir, socketPath) {
  const child = spawn(process.execPath, [path.join(REAL, 'server.js')], {
    cwd: REAL,
    env: {
      PATH: process.env.PATH, NODE_ENV: 'production', DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: '0',
      ORIGIN: 'http://localhost:8099', RP_ID: 'localhost', RP_NAME: 'openGym', FIRST_USER_ADMIN: '1', TRUST_PROXY: '1',
      PASSWORD_LOGIN: '0', INVITE_ONLY: '0', ALLOW_GUEST: '0', HA_INTERNAL_SOCKET: socketPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const port = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`api never announced a port:\n${out}`)), 20_000);
    child.stdout.on('data', () => { const m = /gym-api on :(\d+)/.exec(out); if (m) { clearTimeout(t); resolve(Number(m[1])); } });
    child.once('exit', code => { clearTimeout(t); reject(new Error(`api exited (${code}):\n${out}`)); });
  });
  return { child, port, output: () => out };
}

test('real api: ingress SSO, per-user profiles, CSRF, and the integration write', { skip: !REAL && 'REAL_API_DIR not set (the Integrate step runs this inside the built image)' }, async t => {
  const dataDir = tmpDir('gw-real-data-');
  const sockDir = tmpDir('gw-real-sock-');
  const socketPath = path.join(sockDir, 'internal.sock');
  const api = spawnApi(dataDir, socketPath);
  t.after(() => api.child.kill('SIGTERM'));
  const apiUrl = `http://127.0.0.1:${await api.port}`;
  const { effectiveRoutineId } = await import(pathToFileURL(path.join(REAL, 'queue.js')).href);
  const gw = await startGateway({
    peer: INGRESS_PEER,
    internal: createInternalClient({ socketPath }),
    effectiveRoutineId,
    config: { webUrl: apiUrl, apiUrl, dataDir, envTz: 'UTC' },
  });
  t.after(() => gw.close());

  const as = (haId, name, extra = []) => [['X-Remote-User-Id', haId], ['X-Remote-User-Display-Name', latin1(name)], ...extra];
  const auth = [['Authorization', `Bearer ${TOKEN}`]];
  let one, two;

  await t.test('first HA user: profile created on the first ingress request, /api/me 200 as that user, admin', async () => {
    const r = await request(gw.url, { path: '/api/me', headers: as('ha-user-one', 'Zoë') });
    assert.equal(r.status, 200, r.body.toString());
    one = json(r).user;
    assert.equal(one.name, 'Zoë');
    assert.equal(one.admin, true, 'FIRST_USER_ADMIN: the first profile on the instance');
    assert.ok(gw.log.lines.some(l => l.includes('HA user Zoë is the openGym admin')));
    const again = json(await request(gw.url, { path: '/api/me', headers: as('ha-user-one', 'Renamed In HA') })).user;
    assert.equal(again.id, one.id, 'same HA user, same profile');
    assert.equal(again.name, 'Zoë', 'the name is only used at creation');
  });

  await t.test('second HA user: a different profile; concurrent first requests make exactly one', async () => {
    const rs = await Promise.all(Array.from({ length: 5 }, () => request(gw.url, { path: '/api/me', headers: as('ha-user-two', 'Sam') })));
    assert.ok(rs.every(r => r.status === 200));
    const ids = new Set(rs.map(r => json(r).user.id));
    assert.equal(ids.size, 1);
    two = json(rs[0]).user;
    assert.notEqual(two.id, one.id);
    assert.equal(two.admin, false);
    const profiles = json(await request(gw.url, { path: '/ha/v1/profiles', headers: auth })).profiles;
    assert.deepEqual(profiles.map(p => p.id).sort(), [one.id, two.id].sort());
  });

  await t.test('no identity -> anonymous (401); a forged client cookie never overrides the HA user', async () => {
    assert.equal((await request(gw.url, { path: '/api/me' })).status, 401);
    const r = await request(gw.url, { path: '/api/me', headers: as('ha-user-two', 'Sam', [['Cookie', 'gymsid=forged.value; __Host-gymsid=x']]) });
    assert.equal(json(r).user.id, two.id);
  });

  await t.test('writes through ingress: Origin rule passes upstream CSRF; a cross-site write is still refused', async () => {
    const state = { unit: 'kg', bodyweight: [], workouts: [], routines: [{ id: 'r1', name: 'Push A', ex: [] }], week: { 1: 'r1' }, dayPlan: {} };
    const ha = [['Origin', 'http://homeassistant.local:8123'], ['X-Forwarded-Host', 'homeassistant.local:8123'], ['Content-Type', 'application/json']];
    const cross = await request(gw.url, { method: 'PUT', path: '/api/data', headers: as('ha-user-one', 'Zoë', [...ha, ['Sec-Fetch-Site', 'cross-site']]), body: JSON.stringify({ state }) });
    assert.equal(cross.status, 403, 'upstream CSRF still decides on Sec-Fetch-Site');
    const ok = await request(gw.url, { method: 'PUT', path: '/api/data', headers: as('ha-user-one', 'Zoë', ha), body: JSON.stringify({ state, stamped: true }) });
    assert.equal(ok.status, 200, ok.body.toString());
  });

  await t.test('integration write: no-data 409 for a profile never synced; lb weigh-in lands in kg via the real PUT', async () => {
    const none = await request(gw.url, { method: 'POST', path: `/ha/v1/profiles/${two.id}/bodyweight`, headers: auth, body: '{"weight":70,"unit":"kg"}' });
    assert.equal(none.status, 409);
    const r = await request(gw.url, { method: 'POST', path: `/ha/v1/profiles/${encodeURIComponent(one.id)}/bodyweight`, headers: auth, body: JSON.stringify({ weight: 176.8, unit: 'lb', date: '2026-10-21' }) });
    assert.equal(r.status, 200, r.body.toString());
    assert.deepEqual(json(r).entry, { date: '2026-10-21', value: 80.2, unit: 'kg' });
    const data = json(await request(gw.url, { path: '/api/data', headers: as('ha-user-one', 'Zoë') }));
    assert.deepEqual(data.state.bodyweight.map(e => [e.d, e.w]), [['2026-10-21', 80.2]]);
    assert.equal(data.rev, json(r).rev);
    const unknown = await request(gw.url, { method: 'POST', path: '/ha/v1/profiles/nope/bodyweight', headers: auth, body: '{"weight":70,"unit":"kg"}' });
    assert.equal(unknown.status, 404);
  });

  await t.test('summary from the real data dir', async () => {
    const s = json(await request(gw.url, { path: '/ha/v1/summary', headers: auth }));
    const p1 = s.profiles.find(p => p.id === one.id);
    const p2 = s.profiles.find(p => p.id === two.id);
    assert.equal(p1.body_weight.value, 80.2);
    assert.equal(p1.rev > 0, true);
    assert.equal(p2.rev, 0);
    assert.equal(p2.today.rest_day, true);
  });
});

test('real api: the assistant token is made, kept, re-made after a sign-out, and revoked', { skip: !REAL && 'REAL_API_DIR not set' }, async t => {
  const socketPath = path.join(tmpDir('gw-real-sock-'), 'internal.sock');
  const api = spawnApi(tmpDir('gw-real-data-'), socketPath);
  t.after(() => api.child.kill('SIGTERM'));
  const apiUrl = `http://127.0.0.1:${await api.port}`;
  const internal = createInternalClient({ socketPath });
  const stateDir = tmpDir('gw-real-state-');
  const assistant = enabled => createAssistant({ enabled, stateDir, internal, apiUrl, log: quietLog() });
  const me = token => callApi(apiUrl, 'GET', '/api/token/me', { token });

  assert.equal((await assistant(true).status()).token, null, 'no profile yet');
  const { user } = await internal.haSession('ha-user-one', 'Alex');
  const { token } = await assistant(true).status();
  const who = await me(token);
  assert.equal(who.status, 200);
  assert.equal(who.json.user.id, user.id);
  assert.deepEqual(who.json.token.scopes, { workouts: 'view', plans: 'apply', bodyweight: 'view', measurements: 'off', notes: 'off' });
  assert.equal(who.json.token.exp, null, 'never expires');
  assert.equal((await assistant(true).status()).token, token, 'reused');

  await callApi(apiUrl, 'POST', '/api/logout/all', { token: await internal.session(user.id), body: {} });
  assert.equal((await me(token)).status, 401, 'sign out everywhere ends it');
  const again = (await assistant(true).status()).token;
  assert.notEqual(again, token);
  assert.equal((await me(again)).status, 200);

  await assistant(false).status();
  assert.equal((await me(again)).status, 401, 'off revokes it');
});

// Upstream's own Coach, pointed at the bridge by coach.js, with a stand-in for Home Assistant.
test('real api: the Coach is set up, "Test the Coach" is answered through the bridge, each job names its own profile, and off undoes it', { skip: !REAL && 'REAL_API_DIR not set' }, async t => {
  const socketPath = path.join(tmpDir('gw-real-sock-'), 'internal.sock');
  const dataDir = tmpDir('gw-real-data-');
  const api = spawnApi(dataDir, socketPath);
  t.after(() => api.child.kill('SIGTERM'));
  const apiUrl = `http://127.0.0.1:${await api.port}`;
  const internal = createInternalClient({ socketPath });
  const stateDir = tmpDir('gw-real-state-');
  let coach;
  const consent = createAiConsent({ stateDir: tmpDir('gw-real-consent-') });
  const llm = createLlmBridge({ enabled: true, key: () => coach.key(), holdMs: 200, profileFor: h => internal.coachProfile(h), consent });
  const gw = await startGateway({ llm });
  const make = enabled => createCoach({ enabled, stateDir, internal, apiUrl, baseUrl: `${gw.url}/ha/llm`, log: quietLog() });

  const asked = [];
  let stop = false;
  const headers = [['authorization', `Bearer ${TOKEN}`], ['content-type', 'application/json']];
  const post = (p, body) => request(gw.url, { method: 'POST', path: p, headers, body: JSON.stringify(body) });
  const fakeHa = (async () => {
    while (!stop) {
      const { request: job } = json(await post('/ha/v1/llm/poll', { entities: ['ai_task.stub'], backends: [{ entity_id: 'ai_task.stub', platform: 'stub', label: 'Stub (Stub)' }], preferred: 'ai_task.stub' }));
      if (!job) continue;
      asked.push(job);
      await post('/ha/v1/llm/result', { id: job.id, text: '```json\n{"coach_contract":1,"ok":true}\n```' });
    }
  })();
  // In this order: closing the gateway under a held poll would fail the loop.
  t.after(async () => { stop = true; await fakeHa; await gw.close(); });

  const { user } = await internal.haSession('ha-user-one', 'Alex');
  const admin = async (method, p, body) => (await callApi(apiUrl, method, p, { token: await internal.session(user.id), body, timeoutMs: 100_000 })).json;
  coach = make(true);
  await coach.reconcile();
  const card = await admin('GET', '/api/admin/coach');
  assert.deepEqual([card.enabled, card.provider, card.model, card.auth.state, card.runtime.ok], [true, 'compatible', 'default', 'connected', true]);
  assert.deepEqual(card.knownModels, ['ai_task.stub', 'default']);
  const tested = await admin('POST', '/api/admin/coach/test', {});
  assert.equal(tested.ok, true, tested.error);
  assert.equal(asked.length, 1);
  assert.deepEqual([asked[0].model, asked[0].platform], ['ai_task.stub', 'stub'], 'named, not "the preferred one"');
  assert.equal(asked[0].profile, null, 'a test run is nobody\'s');

  // A real job of each of two profiles, through upstream's job runner and compatible adapter: the
  // bridge names the profile each one is for, from upstream's payload alone.
  const { user: other } = await internal.haSession('ha-user-two', 'Sam');
  for (const u of [user, other]) {
    fs.writeFileSync(path.join(dataDir, `state-${u.id}.json`), JSON.stringify({ coach: { consent: { agreedAt: new Date().toISOString() } } }));
  }
  // Without a yes nothing of a profile's goes to Home Assistant: upstream's job fails, unsent.
  {
    const at = asked.length;
    const r = await callApi(apiUrl, 'POST', '/api/coach/ask', { token: await internal.session(other.id), body: { text: 'Before agreeing' } });
    assert.equal(r.status, 202, JSON.stringify(r.json));
    const running = async () => (await callApi(apiUrl, 'GET', '/api/coach/status', { token: await internal.session(other.id) })).json?.job;
    for (let i = 0; i < 400 && await running(); i++) await new Promise(res => setTimeout(res, 50));
    assert.equal(asked.length, at, 'not handed to Home Assistant');
    // A passing failure for upstream (not counted as a scheduled round's review).
    const last = (await callApi(apiUrl, 'GET', '/api/coach/status', { token: await internal.session(other.id) })).json;
    assert.ok(!JSON.stringify(last).includes('"errorClass":"provider"'), JSON.stringify(last).slice(0, 300));
  }
  for (const u of [user, other]) assert.equal(consent.agree(u.id, 'ai_task.stub|stub'), 'ok');
  for (const u of [other, user]) {
    const at = asked.length;
    const r = await callApi(apiUrl, 'POST', '/api/coach/ask', { token: await internal.session(u.id), body: { text: 'How should I train today?' } });
    assert.equal(r.status, 202, JSON.stringify(r.json));
    for (let i = 0; i < 200 && asked.length === at; i++) await new Promise(res => setTimeout(res, 50));
    // The job finishes (failed: the stand-in answers a test run's shape, so upstream also sends its
    // one repair round), and every request it made named this profile.
    const running = async () => (await callApi(apiUrl, 'GET', '/api/coach/status', { token: await internal.session(u.id) })).json?.job;
    for (let i = 0; i < 200 && await running(); i++) await new Promise(res => setTimeout(res, 50));
    const mine = asked.slice(at);
    assert.ok(mine.length >= 1, `a request for ${u.name}`);
    assert.deepEqual(mine.map(j => j.profile), mine.map(() => u.id));
  }

  coach = make(false);
  await coach.reconcile();
  const after_ = await admin('GET', '/api/admin/coach');
  assert.deepEqual([after_.enabled, after_.provider], [false, 'fixture']);
});
