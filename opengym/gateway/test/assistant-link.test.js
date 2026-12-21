// /mcp/ha/<key> (contract §6.2): the one path that gets the assistant token added.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_PEER, INGRESS_PEER } from '../src/gateway.js';
import { readAssistantToken, resolveOptions, formatResolved } from '../src/options.js';
import { ensureLinkKey } from '../src/token.js';
import { request, startFakeNginx, startGateway, tmpDir } from './helpers/servers.js';

const AT = `ogt_${'a'.repeat(43)}`;
const KEY = 'k'.repeat(43);
const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const track = x => { cleanups.push(x.close); return x; };

async function setup({ peer = HOST_PEER, assistantToken = AT, directAccess = false } = {}) {
  const nginx = track(await startFakeNginx());
  const gw = track(await startGateway({ peer, config: { webUrl: nginx.url, assistantToken, linkKey: KEY, directAccess } }));
  return { nginx, gw };
}

test('the right key from the host peer is forwarded to /mcp with the token', async () => {
  const { nginx, gw } = await setup();
  const r = await request(gw.url, { method: 'POST', path: `/mcp/ha/${KEY}?x=1`, headers: [['Authorization', 'Bearer theirs'], ['Cookie', 'gymsid=x'], ['X-Remote-User-Id', 'u']], body: '{}' });
  assert.equal(r.status, 200);
  const [seen] = nginx.seen;
  assert.equal(seen.url, '/mcp', 'the key never goes upstream');
  assert.equal(seen.headers.authorization, `Bearer ${AT}`);
  assert.equal(seen.headers.cookie, undefined);
  assert.equal(seen.headers['x-remote-user-id'], undefined);
  assert.equal(seen.body.toString(), '{}');
  assert.ok(!gw.log.lines.join('\n').includes(AT));
});

test('a wrong or short key, another peer, or no token: 404 and nothing forwarded', async () => {
  for (const [opts, p] of [
    [{}, `/mcp/ha/${'x'.repeat(43)}`],
    [{}, `/mcp/ha/${KEY.slice(1)}`],
    [{}, `/mcp/ha/${KEY}/`],
    [{}, '/mcp/ha/'],
    [{ peer: '192.168.1.20' }, `/mcp/ha/${KEY}`],
    [{ peer: '192.168.1.20', directAccess: true }, `/mcp/ha/${KEY}`],
    [{ peer: INGRESS_PEER }, `/mcp/ha/${KEY}`],
    [{ assistantToken: '' }, `/mcp/ha/${KEY}`],
  ]) {
    const { nginx, gw } = await setup(opts);
    const r = await request(gw.url, { method: 'POST', path: p, body: '{}' });
    assert.equal(r.status, 404, `${p} ${JSON.stringify(opts)}`);
    assert.equal(nginx.seen.length, 0);
  }
});

test('only POST; plain /mcp never gets the token', async () => {
  const { nginx, gw } = await setup();
  const r = await request(gw.url, { path: `/mcp/ha/${KEY}` });
  assert.deepEqual([r.status, r.headers.allow, nginx.seen.length], [405, 'POST', 0]);
  await request(gw.url, { method: 'POST', path: '/mcp', body: '{}' });
  assert.equal(nginx.seen[0].headers.authorization, undefined);
});

test('the option: read by itself, never a resolved value, a bad one is not quoted', () => {
  const file = path.join(tmpDir(), 'options.json');
  const put = v => fs.writeFileSync(file, JSON.stringify({ assistant_token: v }));
  put(AT);
  assert.deepEqual(readAssistantToken(file), { token: AT, problem: null });
  assert.ok(!formatResolved(resolveOptions({ assistant_token: AT }).resolved).includes(AT));
  put('');
  assert.deepEqual(readAssistantToken(file), { token: '', problem: null });
  put('hunter2\r\nX: y');
  const bad = readAssistantToken(file);
  assert.equal(bad.token, '');
  assert.ok(bad.problem && !bad.problem.includes('hunter2'));
  assert.deepEqual(readAssistantToken(path.join(tmpDir(), 'none.json')), { token: '', problem: null });
});

test('the key is random, kept 0600 and reused', () => {
  const dir = tmpDir();
  const a = ensureLinkKey(dir);
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(ensureLinkKey(dir), a);
  assert.equal(fs.statSync(path.join(dir, 'mcp_link_key')).mode & 0o777, 0o600);
});

test('server.js logs the link once when the option is set, and never the token', async () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'options.json'), JSON.stringify({ assistant_token: AT }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
    env: {
      PATH: process.env.PATH, GATEWAY_PORT: '0', GATEWAY_STATE_DIR: path.join(root, 'g'), OPENGYM_OPTIONS_FILE: path.join(root, 'options.json'),
      UPSTREAM_API_DIR: process.env.UPSTREAM_API_DIR || '/app',
    },
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const until = Date.now() + 10_000;
  while (!out.includes('assistant link') && Date.now() < until) await new Promise(r => setTimeout(r, 50));
  child.kill('SIGKILL');
  const key = fs.readFileSync(path.join(root, 'g', 'mcp_link_key'), 'utf8').trim();
  assert.equal(out.split(key).length - 1, 1);
  assert.ok(out.includes(`http://${os.hostname()}:`) && out.includes(`/mcp/ha/${key}`));
  assert.ok(!out.includes(AT));
});
