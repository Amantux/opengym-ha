// The Coach's memory and persona routes (src/coach-memory.js, contract §6.6) through the real
// gateway handler, with a fake internal listener and a fake api for upstream's GET /api/me.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DIRECT_OFF, INGRESS_PEER } from '../src/gateway.js';
import { appendNote, clean, etagOf, LIMITS, NOTE_LIMIT, profileDir, SAVED_HEADING, SOUL_TEMPLATE, sweepDeleted, writeAtomic } from '../src/coach-memory.js';
import { haSessionStore, json, request, startFakeApi, startFakeInternal, startGateway, tmpDir } from './helpers/servers.js';

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const track = x => { cleanups.push(x.close); return x; };

const HA_A = 'a'.repeat(32);
const HA_B = 'b'.repeat(32);
const HA_OFF = 'c'.repeat(32);
const MD = ['Content-Type', 'text/markdown; charset=utf-8'];
const JSON_T = ['Content-Type', 'application/json'];
const as = ha => [['X-Remote-User-Id', ha], ['X-Remote-User-Name', ha.slice(0, 1)]];

async function setup({ peer = INGRESS_PEER, directAccess = false, dir = tmpDir('gw-mem-'), api = null, now } = {}) {
  const store = haSessionStore({ disabled: new Set([HA_OFF]) });
  const internal = track(await startFakeInternal({
    'POST /internal/ha-session': store.handler,
    'GET /internal/users': async () => [200, { users: store.users }],
  }));
  const fakeApi = api ? track(await startFakeApi(api)) : null;
  const gw = track(await startGateway({
    peer, socketPath: internal.socketPath, now,
    config: { directAccess, coachMemoryDir: dir, ...(fakeApi ? { apiUrl: fakeApi.url } : {}) },
  }));
  const call = (method, p, headers = [], body = null) => request(gw.url, { method, path: p, headers, body });
  return { gw, internal, store, dir, call, fakeApi };
}

test('ingress: GET answers empty documents, the setting off, the limits and the starter persona', async () => {
  const { call } = await setup();
  const r = await call('GET', '/ha/coach-memory', as(HA_A));
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.deepEqual(json(r), { memory: '', soul: '', soul_enabled: false, memory_etag: etagOf(''), limits: LIMITS, soul_template: SOUL_TEMPLATE });
  for (const h of ['## Who you are coaching', '## How to talk to me', '## What matters most', '## Never do']) assert.ok(SOUL_TEMPLATE.includes(h), h);
});

test('ingress without an identity is refused and nothing is written or created', async () => {
  const { call, internal, dir } = await setup();
  assert.equal((await call('GET', '/ha/coach-memory')).status, 401);
  const r = await call('PUT', '/ha/coach-memory/memory', [MD], 'hello');
  assert.equal(r.status, 401);
  assert.match(json(r).error, /Home Assistant sidebar/);
  assert.equal(internal.calls.length, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('the profile comes from the identity only: A cannot read or write B', async () => {
  const { call, store, dir } = await setup();
  assert.equal((await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], '- left shoulder, A')).status, 200);
  assert.equal((await call('PUT', '/ha/coach-memory/memory', [...as(HA_B), JSON_T], JSON.stringify({ text: '- hotel gym, B' }))).status, 200);
  const a = store.users.find(u => u.ha === HA_A).id;
  const b = store.users.find(u => u.ha === HA_B).id;
  assert.equal(fs.readFileSync(path.join(dir, a, 'MEMORY.md'), 'utf8'), '- left shoulder, A');
  assert.equal(fs.readFileSync(path.join(dir, b, 'MEMORY.md'), 'utf8'), '- hotel gym, B');
  assert.equal(json(await call('GET', '/ha/coach-memory', as(HA_A))).memory, '- left shoulder, A');
  assert.equal(json(await call('GET', '/ha/coach-memory', as(HA_B))).memory, '- hotel gym, B');
  // Nothing in the request can name another profile.
  for (const p of [`/ha/coach-memory?profile=${b}`, `/ha/coach-memory/${b}`, '/ha/coach-memory/../coach-memory']) {
    const r = await call('GET', p, [...as(HA_A), ['X-Profile-Id', b]]);
    assert.ok(r.status === 404 || !String(json(r).memory).includes('B'), p);
  }
  const r = await call('GET', `/ha/coach-memory?profile=${b}`, as(HA_A));
  assert.equal(json(r).memory, '- left shoulder, A', 'a query string is ignored');
});

test('files are 0600 in a 0700 directory per profile, and the write is atomic (temp file + rename)', async () => {
  const { call, store, dir } = await setup();
  await call('PUT', '/ha/coach-memory/soul', [...as(HA_A), MD], 'Be blunt.');
  const pdir = path.join(dir, store.users[0].id);
  assert.equal(fs.statSync(pdir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(pdir, 'SOUL.md')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(pdir), ['SOUL.md'], 'no temp file left behind');
  // A reader holding the old file keeps reading the old text: the new one is a new inode.
  const before = fs.statSync(path.join(pdir, 'SOUL.md')).ino;
  const fd = fs.openSync(path.join(pdir, 'SOUL.md'), 'r');
  writeAtomic(pdir, 'SOUL.md', 'Be kind.');
  assert.notEqual(fs.statSync(path.join(pdir, 'SOUL.md')).ino, before);
  assert.equal(fs.readFileSync(fd, 'utf8'), 'Be blunt.');
  fs.closeSync(fd);
  assert.equal(fs.readFileSync(path.join(pdir, 'SOUL.md'), 'utf8'), 'Be kind.');
});

test('size caps: at the limit is saved, one over is 413, and an oversized body is cut off while reading', async () => {
  const { call } = await setup();
  assert.equal((await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], 'x'.repeat(LIMITS.memory))).status, 200);
  assert.equal((await call('PUT', '/ha/coach-memory/soul', [...as(HA_A), JSON_T], JSON.stringify({ text: 'é'.repeat(LIMITS.soul) }))).status, 200);
  for (const [p, n] of [['/ha/coach-memory/memory', LIMITS.memory + 1], ['/ha/coach-memory/soul', LIMITS.soul + 1]]) {
    const r = await call('PUT', p, [...as(HA_A), MD], 'y'.repeat(n));
    assert.equal(r.status, 413, p);
    assert.match(json(r).error, /longer than .* characters\. Shorten it/);
    assert.equal((await call('PUT', p, [...as(HA_A), JSON_T], JSON.stringify({ text: 'y'.repeat(n) }))).status, 413, p);
  }
  // 5 MB is refused without being held: the byte cap applies while reading.
  const big = await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], Buffer.alloc(5 * 1024 * 1024, 0x61));
  assert.equal(big.status, 413);
  const got = json(await call('GET', '/ha/coach-memory', as(HA_A)));
  assert.equal(got.memory, 'x'.repeat(LIMITS.memory), 'a refused write keeps the old text');
  assert.equal(got.soul, 'é'.repeat(LIMITS.soul));
});

test('the soul setting toggles, and only takes a boolean', async () => {
  const { call, store, dir } = await setup();
  const put = (body, t = JSON_T) => call('PUT', '/ha/coach-memory/settings', [...as(HA_A), t], body);
  assert.deepEqual(json(await put('{"soul_enabled":true}')), { ok: true, soul_enabled: true });
  assert.equal(json(await call('GET', '/ha/coach-memory', as(HA_A))).soul_enabled, true);
  const file = path.join(dir, store.users[0].id, 'settings.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { soul: true }, 'the shape the api reads (patch 0002)');
  assert.equal(json(await put('{"soul_enabled":false}')).soul_enabled, false);
  assert.equal(json(await call('GET', '/ha/coach-memory', as(HA_A))).soul_enabled, false);
  for (const bad of ['{"soul_enabled":"true"}', '{}', 'nope']) assert.equal((await put(bad)).status, 400, bad);
  assert.equal((await put('{"soul_enabled":true}', MD)).status, 415);
  assert.equal(json(await call('GET', '/ha/coach-memory', as(HA_B))).soul_enabled, false, "B's setting is B's");
});

test('a disabled profile is refused', async () => {
  const { call, dir } = await setup();
  assert.equal((await call('GET', '/ha/coach-memory', as(HA_OFF))).status, 403);
  const r = await call('PUT', '/ha/coach-memory/memory', [...as(HA_OFF), MD], 'x');
  assert.equal(r.status, 403);
  assert.match(json(r).error, /disabled/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a PUT needs a non-simple Content-Type and is refused cross-site', async () => {
  const { call } = await setup();
  for (const t of [null, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
    const r = await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), ...(t ? [['Content-Type', t]] : [])], 'x');
    assert.equal(r.status, 415, String(t));
  }
  assert.equal((await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD, ['Sec-Fetch-Site', 'cross-site']], 'x')).status, 403);
  assert.equal((await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD, ['Sec-Fetch-Site', 'same-origin']], 'x')).status, 200);
});

test('unknown sub-paths and methods are 404, never proxied to openGym', async () => {
  const { call } = await setup();
  // A body only where node frames one (it sends a GET's or DELETE's raw, unframed).
  for (const [m, p] of [['GET', '/ha/coach-memory/memory'], ['POST', '/ha/coach-memory'], ['DELETE', '/ha/coach-memory/memory'], ['PUT', '/ha/coach-memory/x']]) {
    assert.equal((await call(m, p, [...as(HA_A), MD], m === 'PUT' || m === 'POST' ? 'x' : null)).status, 404, `${m} ${p}`);
  }
});

test('control characters are removed, newlines and tabs kept', async () => {
  assert.equal(clean('a\u0000b\r\nc\td\u001b\u0085e\rf'), 'ab\nc\tde\nf');
  const { call } = await setup();
  const r = await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], 'line\u0007 one\r\nline two');
  assert.equal(json(r).memory, 'line one\nline two');
});

test('profile ids: only upstream-shaped ids map to a directory, never outside the base', () => {
  const base = tmpDir('gw-mem-');
  assert.equal(profileDir(base, 'Ab9_-x'), path.join(base, 'Ab9_-x'));
  for (const id of ['', '.', '..', '../x', 'x/..', 'x/y', '/x', 'x\u0000', 'a'.repeat(65), null, 7]) assert.equal(profileDir(base, id), null, String(id));
  assert.equal(profileDir('', 'abc'), null);
});

test('no directory configured: the routes answer 404', async () => {
  const { call } = await setup({ dir: '' });
  assert.equal((await call('GET', '/ha/coach-memory', as(HA_A))).status, 404);
});

test('not ingress, direct access off: 403, and identity headers are not trusted', async () => {
  const { call, internal, dir } = await setup({ peer: '172.30.32.1' });
  const r = await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], 'x');
  assert.equal(r.status, 403);
  assert.deepEqual(json(r), DIRECT_OFF);
  assert.equal(internal.calls.length, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("direct access: upstream's own session cookie names the profile; forged identity headers and Bearer do not", async () => {
  const sessions = { 'gymsid=cookie-u7': 'u7', 'gymsid=cookie-u8': 'u8' };
  const { call, dir, fakeApi, internal } = await setup({ peer: '192.168.1.20', directAccess: true, api: {
    'GET /api/me': async req => {
      const id = sessions[req.headers.cookie];
      return id ? [200, { user: { id, name: id } }] : [401, { error: 'not signed in' }];
    },
  } });
  const r = await call('PUT', '/ha/coach-memory/memory', [MD, ['Cookie', 'gymsid=cookie-u7']], 'seven');
  assert.equal(r.status, 200);
  assert.equal(fs.readFileSync(path.join(dir, 'u7', 'MEMORY.md'), 'utf8'), 'seven');
  assert.equal(json(await call('GET', '/ha/coach-memory', [['Cookie', 'gymsid=cookie-u8']])).memory, '', "u8 sees its own, not u7's");
  // An ingress identity from a LAN peer, or a Bearer, is no identity at all.
  assert.equal((await call('GET', '/ha/coach-memory', [...as(HA_A), ['Authorization', 'Bearer gymsid=cookie-u7']])).status, 401);
  assert.equal(internal.calls.length, 0, 'the HA identity path is never asked for a LAN peer');
  assert.equal(fakeApi.calls.every(c => c.headers.authorization === undefined), true, 'only the cookie is forwarded');
});

test('without Sec-Fetch-Site, a PUT with a foreign Origin is refused; its own host passes', async () => {
  const { call, gw } = await setup();
  const host = new URL(gw.url).host;
  assert.equal((await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD, ['Origin', 'https://evil.example']], 'x')).status, 403);
  assert.equal((await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD, ['Origin', `http://${host}`]], 'x')).status, 200);
});

test("a deleted profile's folder is swept; live and disabled ones stay; a failed lookup removes nothing", async () => {
  const dir = tmpDir('gw-mem-');
  for (const id of ['live1', 'off1', 'gone1']) writeAtomic(path.join(dir, id), 'MEMORY.md', id);
  fs.writeFileSync(path.join(dir, 'stray.txt'), 'not a folder');
  const users = [{ id: 'live1' }, { id: 'off1', disabled: true }];
  const quiet = { log() {} };
  assert.equal(await sweepDeleted({ dir, internal: { users: async () => { throw new Error('down'); } }, log: quiet }), 0);
  assert.equal(await sweepDeleted({ dir, internal: { users: async () => [] }, log: quiet }), 0, 'an empty answer is not trusted');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['gone1', 'live1', 'off1', 'stray.txt']);
  assert.equal(await sweepDeleted({ dir, internal: { users: async () => users }, log: quiet }), 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['live1', 'off1', 'stray.txt']);
});

// ---- POST /ha/coach-memory/memory/append: a note saved from a Coach answer -------------------

const DAY = Date.parse('2026-12-24T23:30:00Z'); // UTC date 2026-12-24
const APPEND = '/ha/coach-memory/memory/append';
const note = (ha, text, extra = []) => [APPEND, [...as(ha), JSON_T, ...extra], JSON.stringify({ text })];

test('append: a dated bullet under one heading, created once at the end; returns the length and limit', async () => {
  const { call, store, dir } = await setup({ now: () => DAY });
  assert.equal((await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], '# Me\n- left shoulder\n')).status, 200);
  const r1 = await call('POST', ...note(HA_A, '  Deload weeks: keep the sets, halve the weight  '));
  assert.equal(r1.status, 200);
  const file = path.join(dir, store.users[0].id, 'MEMORY.md');
  assert.equal(fs.readFileSync(file, 'utf8'), `# Me\n- left shoulder\n\n${SAVED_HEADING}\n\n- 2026-12-24: Deload weeks: keep the sets, halve the weight\n`);
  assert.equal(json(r1).duplicate, false);
  assert.equal(json(r1).length, fs.readFileSync(file, 'utf8').length);
  assert.equal(json(r1).limit, LIMITS.memory);
  assert.equal(json(r1).memory_etag, etagOf(fs.readFileSync(file, 'utf8')));
  await call('POST', ...note(HA_A, 'Two lines\n\nsecond line'));
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.split(SAVED_HEADING).length, 2, 'the heading exists once');
  assert.ok(text.endsWith('- 2026-12-24: Deload weeks: keep the sets, halve the weight\n- 2026-12-24: Two lines\n  second line\n'), text);
});

test('append: into the existing section, before the next heading; a note on an empty memory', () => {
  assert.equal(appendNote('', 'x', '2026-01-02').text, `${SAVED_HEADING}\n\n- 2026-01-02: x\n`);
  const doc = `# Me\n\n${SAVED_HEADING}\n\n- 2026-01-01: a\n\n## Later\n- b\n`;
  assert.equal(appendNote(doc, 'c', '2026-01-02').text, `# Me\n\n${SAVED_HEADING}\n\n- 2026-01-01: a\n- 2026-01-02: c\n\n## Later\n- b\n`);
});

test('append: an identical note under the heading is not added twice; the same text elsewhere does not count', async () => {
  const { call, store, dir } = await setup({ now: () => DAY });
  await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], '- hotel gym only\n');
  assert.equal(json(await call('POST', ...note(HA_A, 'hotel gym only'))).duplicate, false, 'outside the heading it is not a duplicate');
  const file = path.join(dir, store.users[0].id, 'MEMORY.md');
  const before = fs.readFileSync(file, 'utf8');
  for (const t of ['hotel gym only', '  hotel gym only\n']) {
    const r = await call('POST', ...note(HA_A, t));
    assert.equal(r.status, 200);
    assert.equal(json(r).duplicate, true);
  }
  assert.equal(json(await call('POST', ...note(HA_A, 'a\nb'))).duplicate, false);
  assert.equal(json(await call('POST', ...note(HA_A, 'a\n\nb'))).duplicate, true, 'a multi-line note is matched too');
  assert.equal(fs.readFileSync(file, 'utf8').split('hotel gym only').length, before.split('hotel gym only').length, 'duplicates added nothing');
});

test('append: over the memory limit is 409 with what to do, and the file stays byte-identical', async () => {
  const { call, store, dir } = await setup({ now: () => DAY });
  const full = 'x'.repeat(LIMITS.memory - 20);
  await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], full);
  const file = path.join(dir, store.users[0].id, 'MEMORY.md');
  const before = fs.readFileSync(file);
  const r = await call('POST', ...note(HA_A, 'short note'));
  assert.equal(r.status, 409);
  assert.match(json(r).error, /Coach memory is full .*Open Coach memory, remove what is no longer true/);
  assert.ok(fs.readFileSync(file).equals(before), 'nothing dropped, nothing truncated');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['MEMORY.md'], 'no temp file left');
});

test('append: a note is 1 to 600 characters after trimming; control characters stripped; JSON only', async () => {
  const { call, store, dir } = await setup({ now: () => DAY });
  assert.equal((await call('POST', ...note(HA_A, ' \n\t '))).status, 400);
  assert.equal((await call('POST', ...note(HA_A, 'y'.repeat(NOTE_LIMIT + 1)))).status, 413);
  assert.equal((await call('POST', ...note(HA_A, 'y'.repeat(NOTE_LIMIT)))).status, 200);
  assert.equal((await call('POST', APPEND, [...as(HA_A), MD], 'plain')).status, 415);
  assert.equal((await call('POST', APPEND, [...as(HA_A), ['Content-Type', 'text/plain']], '{"text":"x"}')).status, 415);
  assert.equal((await call('POST', APPEND, [...as(HA_A), JSON_T], '{"text": 3}')).status, 400);
  const r = await call('POST', ...note(HA_A, 'bell\u0007 esc\u001b[31m red\u0085\r\nnext\tline'));
  assert.equal(r.status, 200);
  assert.ok(json(r).memory.endsWith('- 2026-12-24: bell esc[31m red\n  next\tline\n'), json(r).memory);
  assert.ok(fs.readFileSync(path.join(dir, store.users[0].id, 'MEMORY.md'), 'utf8').endsWith('red\n  next\tline\n'));
});

test('append: identity required; cross-site refused; A never appends to B', async () => {
  const { call, store, dir, internal } = await setup({ now: () => DAY });
  const r = await call('POST', APPEND, [JSON_T], JSON.stringify({ text: 'x' }));
  assert.equal(r.status, 401);
  assert.match(json(r).error, /Home Assistant sidebar/);
  assert.equal(internal.calls.length, 0);
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing written without an identity');
  assert.equal((await call('POST', ...note(HA_A, 'x', [['Sec-Fetch-Site', 'cross-site']]))).status, 403);
  assert.equal((await call('POST', ...note(HA_A, 'x', [['Origin', 'https://evil.example']]))).status, 403);
  assert.equal((await call('POST', ...note(HA_OFF, 'x'))).status, 403);
  await call('PUT', '/ha/coach-memory/memory', [...as(HA_B), MD], 'B only');
  assert.equal((await call('POST', ...note(HA_A, 'note of A', [['X-Profile-Id', 'whatever']]))).status, 200);
  const b = store.users.find(u => u.ha === HA_B).id;
  const a = store.users.find(u => u.ha === HA_A).id;
  assert.equal(fs.readFileSync(path.join(dir, b, 'MEMORY.md'), 'utf8'), 'B only');
  assert.match(fs.readFileSync(path.join(dir, a, 'MEMORY.md'), 'utf8'), /note of A/);
});

test('append: direct access needs the session cookie', async () => {
  const { call, dir } = await setup({ peer: '192.168.1.20', directAccess: true, now: () => DAY, api: {
    'GET /api/me': async req => (req.headers.cookie === 'gymsid=s7' ? [200, { user: { id: 'u7' } }] : [401, {}]),
  } });
  assert.equal((await call('POST', APPEND, [JSON_T, ['Authorization', 'Bearer x']], '{"text":"x"}')).status, 401);
  assert.equal((await call('POST', APPEND, [JSON_T, ['Cookie', 'gymsid=s7']], '{"text":"seven"}')).status, 200);
  assert.match(fs.readFileSync(path.join(dir, 'u7', 'MEMORY.md'), 'utf8'), /: seven\n$/);
});

test('append: concurrent appends for one profile all land', async () => {
  const { call, store, dir } = await setup({ now: () => DAY });
  await call('GET', '/ha/coach-memory', as(HA_A)); // the profile exists before the burst
  const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => call('POST', ...note(HA_A, `note ${i}`))));
  assert.deepEqual(rs.map(r => r.status), Array(12).fill(200));
  const text = fs.readFileSync(path.join(dir, store.users[0].id, 'MEMORY.md'), 'utf8');
  for (let i = 0; i < 12; i++) assert.ok(text.includes(`- 2026-12-24: note ${i}\n`), `note ${i}`);
  assert.equal(text.split(SAVED_HEADING).length, 2);
});

test('PUT memory with a stale base is 409 and keeps the appended note; a current base saves', async () => {
  const { call, store, dir } = await setup({ now: () => DAY });
  await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), MD], '- mine');
  const base = json(await call('GET', '/ha/coach-memory', as(HA_A))).memory_etag;
  await call('POST', ...note(HA_A, 'from the chat'));
  const file = path.join(dir, store.users[0].id, 'MEMORY.md');
  const before = fs.readFileSync(file, 'utf8');
  const r = await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), JSON_T], JSON.stringify({ text: '- mine, edited', base }));
  assert.equal(r.status, 409);
  assert.match(json(r).error, /changed since you opened it/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const fresh = json(await call('GET', '/ha/coach-memory', as(HA_A))).memory_etag;
  const ok = await call('PUT', '/ha/coach-memory/memory', [...as(HA_A), JSON_T], JSON.stringify({ text: before + '- more', base: fresh }));
  assert.equal(ok.status, 200);
  assert.equal(json(ok).memory_etag, etagOf(before + '- more'));
});
