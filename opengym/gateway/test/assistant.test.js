// The assistant_access option (contract §6.2, §8): the token the gateway keeps, its loopback
// route, and what discovery tells the Supervisor about it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createAssistant, pickProfile, SCOPES, TOKEN_NAME } from '../src/assistant.js';
import { runAssistantDiscovery } from '../src/discovery.js';
import { createInternalClient } from '../src/internal.js';
import { readAssistantOptions, resolveOptions } from '../src/options.js';
import { close, listen, request, startFakeApi, startFakeInternal, startGateway, quietLog, tmpDir, json, TOKEN } from './helpers/servers.js';

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const track = x => { cleanups.push(x.close); return x; };

const UUID = 'a'.repeat(32);
const person = (id, name, extra = {}) => ({ id, name, admin: false, disabled: false, ha: null, ...extra });

// Upstream's users and token routes, as far as the gateway uses them. Sessions are "s-<uid>".
async function world(users = [person('u1', 'Alex', { admin: true })]) {
  const rows = []; // { id, uid, name, scopes, days, token }
  let made = 0;
  const uidOf = req => String(req.headers.authorization).replace('Bearer s-', '');
  const view = uid => rows.filter(r => r.uid === uid).map(({ id, name }) => ({ id, name }));
  const internal = track(await startFakeInternal({
    'GET /internal/users': async () => [200, { users }],
    'POST /internal/session': async b => (users.some(u => u.id === b.uid && !u.disabled) ? [200, { token: `s-${b.uid}` }] : [404, {}]),
  }));
  const api = track(await startFakeApi({
    'GET /api/tokens': async req => [200, { tokens: view(uidOf(req)) }],
    'POST /api/tokens': async (req, body) => {
      const row = { id: `t_${++made}`, uid: uidOf(req), ...body, token: `ogt_${String(made).repeat(43).slice(0, 43)}` };
      rows.push(row);
      return [200, { token: row.token, id: row.id, tokens: view(row.uid) }];
    },
    'POST /api/tokens/revoke': async (req, body) => {
      const i = rows.findIndex(r => r.uid === uidOf(req) && r.id === body.id);
      if (i >= 0) rows.splice(i, 1);
      return [200, { ok: true }];
    },
  }));
  const stateDir = tmpDir();
  const log = quietLog();
  const assistant = (opts = {}) => createAssistant({ enabled: true, stateDir, apiUrl: api.url, internal: createInternalClient({ socketPath: internal.socketPath }), log, ...opts });
  const stored = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'assistant.json'), 'utf8'));
  return { users, rows, assistant, stateDir, log, api, stored, made: () => made };
}

test('the profile: the named one, else the only one, else the admin', () => {
  const a = person('u1', 'Alex', { admin: true });
  const b = person('u2', 'Sam');
  assert.equal(pickProfile([b], '').user, b);
  assert.equal(pickProfile([b, a], '').user, a);
  assert.equal(pickProfile([a, b], 'sam').user, b);
  for (const [users, wanted] of [[[], ''], [[a, b], 'Kim'], [[b, person('u3', 'sam')], 'Sam'], [[b, person('u3', 'Kim')], '']]) {
    assert.ok(pickProfile(users, wanted).why, `${users.length} ${wanted}`);
  }
});

test('on: one scoped token, kept 0600, reused across restarts, never logged', async () => {
  const w = await world();
  const a = w.assistant();
  const [one, two] = await Promise.all([a.status(), a.status()]);
  assert.match(one.token, /^ogt_/);
  assert.equal(two.token, one.token);
  assert.equal(w.made(), 1);
  assert.deepEqual([w.rows[0].name, w.rows[0].scopes, w.rows[0].days, w.rows[0].uid], [TOKEN_NAME, SCOPES, 0, 'u1']);
  assert.equal((await w.assistant().status()).token, one.token, 'after a restart');
  assert.equal(w.made(), 1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(w.stateDir, 'assistant.json')).mode & 0o777, 0o600);
  assert.ok(!w.log.lines.join('\n').includes(one.token));
});

test('no profile yet: waits, then mints without a restart', async () => {
  const w = await world([]);
  const a = w.assistant();
  assert.equal((await a.status()).token, null);
  assert.equal((await a.status()).token, null);
  assert.equal(w.log.lines.filter(l => l.includes('waiting')).length, 1, 'said once');
  w.users.push(person('u1', 'Alex', { admin: true }));
  assert.match((await a.status()).token, /^ogt_/);
});

test('revoked in openGym (or ended with the sessions): a new one; a leftover of that name goes', async () => {
  const w = await world();
  const a = w.assistant();
  const first = (await a.status()).token;
  w.rows.splice(0, 1, { id: 't_left', uid: 'u1', name: TOKEN_NAME }, { id: 't_mine', uid: 'u1', name: 'my script' });
  const second = (await a.status()).token;
  assert.notEqual(second, first);
  assert.deepEqual(w.rows.map(r => r.id).sort(), ['t_2', 't_mine']);
});

test('the chosen profile stays; changing the option moves the token and revokes the old one', async () => {
  const w = await world([person('u2', 'Sam')]);
  const token = (await w.assistant().status()).token;
  w.users.push(person('u1', 'Alex', { admin: true }));
  assert.equal((await w.assistant().status()).token, token, 'a second profile does not move it');
  const moved = (await w.assistant({ profile: 'Alex' }).status()).token;
  assert.notEqual(moved, token);
  assert.deepEqual(w.rows.map(r => r.uid), ['u1']);
  assert.equal((await w.assistant({ profile: 'nobody' }).status()).token, null, 'a name that matches no profile');
  assert.equal(w.rows.length, 0);
});

test('off: revoked, withdrawn once discovery says so; a disabled profile is retried', async () => {
  const w = await world([person('u1', 'Alex', { admin: true }), person('u2', 'Sam')]);
  const on = w.assistant({ profile: 'Sam' });
  await on.status();
  await on.announced(UUID);
  w.users[1].disabled = true;
  const off = w.assistant({ enabled: false });
  assert.deepEqual(await off.status(), { enabled: false, token: null, uuid: UUID, pending: true });
  assert.equal(w.rows.length, 1);
  w.users[1].disabled = false;
  assert.deepEqual(await off.status(), { enabled: false, token: null, uuid: UUID, pending: false });
  assert.equal(w.rows.length, 0);
  await off.announced(null);
  assert.deepEqual(w.stored(), {});
});

test('off and never on: nothing is asked of openGym', async () => {
  const w = await world();
  assert.deepEqual(await w.assistant({ enabled: false }).status(), { enabled: false, token: null, uuid: null, pending: false });
  assert.equal(w.api.calls.length, 0);
});

test('/ha/v1/assistant: loopback with the integration token, nobody else', async () => {
  const w = await world();
  const auth = [['Authorization', `Bearer ${TOKEN}`]];
  const gw = track(await startGateway({ assistant: w.assistant() }));
  const got = await request(gw.url, { path: '/ha/v1/assistant', headers: auth });
  assert.match(json(got).token, /^ogt_/);
  assert.equal((await request(gw.url, { path: '/ha/v1/assistant' })).status, 401);
  assert.equal((await request(gw.url, { method: 'POST', path: '/ha/v1/assistant', headers: auth, body: '{"uuid":"../x"}' })).status, 400);
  assert.equal((await request(gw.url, { method: 'POST', path: '/ha/v1/assistant', headers: auth, body: JSON.stringify({ uuid: UUID }) })).status, 200);
  assert.equal(w.stored().uuid, UUID);
  for (const peer of ['172.30.32.1', '172.30.32.2', '192.168.1.20']) {
    const other = track(await startGateway({ peer, assistant: w.assistant() }));
    assert.equal((await request(other.url, { path: '/ha/v1/assistant', headers: auth })).status, 404, peer);
  }
});

test('the /mcp/ha/ link is gone', async () => {
  const gw = track(await startGateway({ peer: '172.30.32.1' }));
  assert.equal((await request(gw.url, { method: 'POST', path: `/mcp/ha/${'k'.repeat(43)}`, body: '{}' })).status, 403);
});

test('the options: a boolean and a profile name', () => {
  const file = path.join(tmpDir(), 'options.json');
  fs.writeFileSync(file, JSON.stringify({ assistant_access: true, assistant_profile: ' Zoë K ' }));
  assert.deepEqual(readAssistantOptions(file), { enabled: true, profile: 'Zoë K' });
  assert.deepEqual(readAssistantOptions(path.join(tmpDir(), 'none.json')), { enabled: false, profile: '' });
  assert.ok(resolveOptions({ assistant_access: 'yes' }).problems.some(p => p.includes('assistant_access')));
  assert.ok(resolveOptions({ assistant_profile: 3 }).problems.some(p => p.includes('assistant_profile')));
});

// Discovery against a fake gateway and a fake Supervisor, one `rounds` step per poll.
async function discoveryWorld(states, { deleteStatus = 200 } = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const call = `${req.method} ${req.url}`;
    calls.push({ call, body, auth: req.headers.authorization });
    let out = [200, {}];
    if (call === 'GET /ha/v1/assistant') out = [200, states.length > 1 ? states.shift() : states[0]];
    if (call === 'GET /addons/self/info') out = [200, { data: { hostname: 'local-opengym' } }];
    if (call === 'POST /discovery') out = [200, { data: { uuid: UUID } }];
    if (req.method === 'DELETE') out = [deleteStatus, {}];
    res.writeHead(out[0], { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out[1]));
  });
  const { port } = await listen(server, 0, '127.0.0.1');
  cleanups.push(() => close(server));
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'integration_token'), TOKEN);
  const lines = [];
  const run = rounds => runAssistantDiscovery({
    env: { SUPERVISOR_TOKEN: 'sup', SUPERVISOR_API: `http://127.0.0.1:${port}`, GATEWAY_PORT: String(port), GATEWAY_STATE_DIR: dir },
    log: l => lines.push(l), sleep: async () => {}, rounds,
  });
  return { calls, lines, run, of: c => calls.filter(x => x.call === c) };
}

const T1 = `ogt_${'1'.repeat(43)}`;
const T2 = `ogt_${'2'.repeat(43)}`;
const on = token => ({ enabled: true, token, uuid: null, pending: false });

test('discovery: service mcp with url and token, again only when the token changes', async () => {
  const d = await discoveryWorld([on(null), on(T1), on(T1), on(T2)]);
  await d.run(5);
  const [first, second] = d.of('POST /discovery');
  assert.equal(d.of('POST /discovery').length, 2);
  assert.equal(first.auth, 'Bearer sup');
  assert.equal(first.body.service, 'mcp');
  assert.match(first.body.config.url, /^http:\/\/local-opengym:\d+\/mcp$/);
  assert.deepEqual([first.body.config.token, second.body.config.token], [T1, T2]);
  assert.deepEqual(d.of('POST /ha/v1/assistant').map(c => c.body), [{ uuid: UUID }, { uuid: UUID }]);
  assert.ok(d.lines.every(l => !l.includes('ogt_')), 'no token in the log');
});

test('discovery: off withdraws (a 404 counts as done) and stops; a failing withdrawal is retried', async () => {
  for (const deleteStatus of [200, 404]) {
    const d = await discoveryWorld([{ enabled: false, token: null, uuid: UUID }, { enabled: false, token: null, uuid: null }], { deleteStatus });
    await d.run(Infinity);
    assert.equal(d.of(`DELETE /discovery/${UUID}`).length, 1);
    assert.deepEqual(d.of('POST /ha/v1/assistant').map(c => c.body), [{ uuid: null }]);
    assert.equal(d.of('POST /discovery').length, 0);
  }
  const d = await discoveryWorld([{ enabled: false, token: null, uuid: UUID }], { deleteStatus: 500 });
  await d.run(3);
  assert.equal(d.of(`DELETE /discovery/${UUID}`).length, 3);
  assert.equal(d.of('POST /ha/v1/assistant').length, 0);
  assert.equal(d.lines.filter(l => l.includes('failed')).length, 1, 'said once');
});

test('discovery: off and never on: one question, no Supervisor call', async () => {
  const d = await discoveryWorld([{ enabled: false, token: null, uuid: null, pending: false }]);
  await d.run(Infinity);
  assert.deepEqual(d.calls.map(c => c.call), ['GET /ha/v1/assistant']);
});
