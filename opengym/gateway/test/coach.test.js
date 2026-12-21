// The coach_uses_home_assistant option (contract §6.3): the OpenAI-shaped bridge Home Assistant
// answers, and what the add-on does to openGym's Coach settings.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCoach } from '../src/coach.js';
import { createLlmBridge, instructionsFor } from '../src/llm.js';
import { createInternalClient } from '../src/internal.js';
import { readCoachOption, resolveOptions } from '../src/options.js';
import { json, request, startFakeApi, startFakeInternal, startGateway, quietLog, tmpDir, TOKEN } from './helpers/servers.js';

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const track = x => { cleanups.push(x.close); return x; };

const KEY = 'k'.repeat(43);
const ha = [['authorization', `Bearer ${TOKEN}`], ['content-type', 'application/json']];
const app = [['authorization', `Bearer ${KEY}`], ['content-type', 'application/json']];

async function bridge({ enabled = true, ...opts } = {}, gatewayOpts = {}) {
  const llm = createLlmBridge({ enabled, key: () => (enabled ? KEY : null), holdMs: 100, ...opts });
  const gw = track(await startGateway({ llm, ...gatewayOpts }));
  const poll = (entities = ['ai_task.one']) => request(gw.url, { method: 'POST', path: '/ha/v1/llm/poll', headers: ha, body: JSON.stringify({ entities }) }).then(json);
  const result = body => request(gw.url, { method: 'POST', path: '/ha/v1/llm/result', headers: ha, body: JSON.stringify(body) });
  const models = () => request(gw.url, { path: '/ha/llm/v1/models', headers: app });
  const chat = body => request(gw.url, { method: 'POST', path: '/ha/llm/v1/chat/completions', headers: app, body: JSON.stringify(body) });
  return { gw, poll, result, models, chat };
}
const ask = { model: 'default', stream: true, messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Plan' }] };

test('instructions: the messages, and the wanted shape in words', () => {
  assert.equal(instructionsFor({ messages: ask.messages }), 'Rules\n\nPlan');
  const s = instructionsFor({ ...ask, response_format: { type: 'json_schema', json_schema: { schema: { type: 'object' } } } });
  assert.match(s, /JSON Schema:\n\{"type":"object"\}$/);
  assert.match(instructionsFor({ ...ask, response_format: { type: 'json_object' } }), /JSON object only/);
  assert.equal(instructionsFor({}), null);
});

test('a chat request is handed to the poll and its answer returned', async () => {
  const b = await bridge();
  assert.equal((await b.models()).status, 409, 'Home Assistant has not asked yet');
  assert.deepEqual(await b.poll(), { enabled: true, request: null });
  assert.deepEqual(json(await b.models()).data.map(m => m.id), ['default', 'ai_task.one']);
  const held = b.poll();
  const answer = b.chat(ask);
  const { request: job } = await held;
  assert.deepEqual([job.model, job.instructions], [null, 'Rules\n\nPlan']);
  assert.equal((await b.result({ id: job.id, text: '{"ok":true}' })).status, 200);
  const res = await answer;
  assert.equal(res.status, 200);
  assert.equal(json(res).choices[0].message.content, '{"ok":true}');
  assert.equal((await b.result({ id: job.id, text: 'late' })).status, 404);
});

test('a named entity is passed on; an unknown one, an error and no entity say why', async () => {
  const b = await bridge();
  await b.poll([]);
  assert.match(json(await b.models()).error.message, /no AI Task entity/);
  await b.poll(['ai_task.one', 'light.kitchen']);
  assert.equal((await b.chat({ ...ask, model: 'light.kitchen' })).status, 422);
  const answer = b.chat({ ...ask, model: 'ai_task.one' });
  const { request: job } = await b.poll();
  assert.equal(job.model, 'ai_task.one');
  await b.result({ id: job.id, error: 'quota used up' });
  const res = await answer;
  assert.equal(res.status, 422);
  assert.equal(json(res).error.message, 'Home Assistant: quota used up');
});

test('no answer in time ends the request', async () => {
  const b = await bridge({ answerMs: 50 });
  await b.poll();
  assert.match(json(await b.chat(ask)).error.message, /in time/);
});

test('the model side is for this container with the key only, and nothing while off', async () => {
  const on = await bridge();
  await on.poll();
  assert.equal((await request(on.gw.url, { path: '/ha/llm/v1/models' })).status, 401);
  assert.equal((await request(on.gw.url, { path: '/ha/llm/v1/models', headers: ha })).status, 401, 'the integration token is not the key');
  assert.equal((await request(on.gw.url, { path: '/ha/llm/v1/other', headers: app })).status, 404);
  assert.equal((await request(on.gw.url, { method: 'POST', path: '/ha/v1/llm/poll' })).status, 401);
  const lan = await bridge({}, { peer: '192.168.1.20' });
  await lan.poll();
  assert.equal((await lan.models()).status, 404, 'another peer, even with the key');
  const off = await bridge({ enabled: false });
  assert.deepEqual(await off.poll(), { enabled: false, request: null });
  assert.equal((await off.models()).status, 404);
});

/* ---------- the Coach settings ---------- */

const BASE = 'http://127.0.0.1:8099/ha/llm';

// Upstream's /api/admin/coach routes as far as the add-on uses them, including that a new address
// for a provider drops the key stored for the old one.
async function world(start = {}, users = [{ id: 'u1', name: 'Alex', admin: true, disabled: false }]) {
  const cfg = { enabled: false, provider: 'fixture', baseUrl: null, model: null, key: null, ...start };
  const writes = [];
  const internal = track(await startFakeInternal({
    'GET /internal/users': async () => [200, { users }],
    'POST /internal/session': async () => [200, { token: 's-admin' }],
  }));
  const ours = () => cfg.provider === 'compatible';
  const api = track(await startFakeApi({
    'GET /api/admin/coach': async () => [200, {
      enabled: cfg.enabled, provider: cfg.provider, baseUrl: ours() ? cfg.baseUrl : null, model: ours() ? cfg.model : null,
      providers: [{ id: 'compatible', connected: !!cfg.key }],
    }],
    'POST /api/admin/coach/config': async (req, body) => {
      writes.push(body);
      if (body.provider) cfg.provider = body.provider;
      if (body.enabled !== undefined) cfg.enabled = body.enabled;
      if (body.model !== undefined) cfg.model = body.model || null;
      if (body.baseUrl !== undefined && body.baseUrl !== cfg.baseUrl) { if (cfg.baseUrl) cfg.key = null; cfg.baseUrl = body.baseUrl; }
      return [200, { ok: true }];
    },
    'POST /api/admin/coach/connect': async (req, body) => { cfg.key = body.token; return [200, { ok: true }]; },
    'POST /api/admin/coach/disconnect': async () => { cfg.key = null; return [200, { ok: true }]; },
  }));
  const stateDir = tmpDir();
  const log = quietLog();
  const coach = enabled => createCoach({ enabled, stateDir, apiUrl: api.url, baseUrl: BASE, internal: createInternalClient({ socketPath: internal.socketPath }), log });
  return { cfg, writes, users, coach, stateDir, log };
}

test('on: the Coach points here with its own key, once; off: as before', async () => {
  const w = await world();
  const c = w.coach(true);
  await c.reconcile();
  assert.deepEqual(w.cfg, { enabled: true, provider: 'compatible', baseUrl: BASE, model: 'default', key: c.key() });
  assert.ok(c.key() && !w.log.lines.join('\n').includes(c.key()));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(w.stateDir, 'coach.json')).mode & 0o777, 0o600);
  const count = w.writes.length;
  await w.coach(true).reconcile();
  assert.equal(w.writes.length, count, 'a restart changes nothing');
  await w.coach(false).reconcile();
  assert.deepEqual([w.cfg.enabled, w.cfg.provider, w.cfg.key, w.cfg.model], [false, 'fixture', null, null]);
  await w.coach(true).reconcile();
  assert.equal(w.cfg.key, w.coach(true).key(), 'on again');
});

test('an admin\'s own keyless endpoint comes back when the option goes off', async () => {
  const w = await world({ enabled: true, provider: 'compatible', baseUrl: 'http://ollama:11434', model: 'llama' });
  await w.coach(true).reconcile();
  assert.equal(w.cfg.baseUrl, BASE);
  await w.coach(false).reconcile();
  assert.deepEqual(w.cfg, { enabled: true, provider: 'compatible', baseUrl: 'http://ollama:11434', model: 'llama', key: null });
});

test('their endpoint with a key is left alone, since changing it would delete the key', async () => {
  const w = await world({ enabled: true, provider: 'openai', baseUrl: 'https://llm.example', key: 'theirs' });
  await w.coach(true).reconcile();
  assert.deepEqual([w.cfg.provider, w.cfg.baseUrl, w.cfg.key], ['openai', 'https://llm.example', 'theirs']);
  assert.ok(w.log.lines.some(l => l.includes('not changed')));
});

test('a provider picked afterwards stays, on and off', async () => {
  const w = await world();
  await w.coach(true).reconcile();
  w.cfg.provider = 'anthropic';
  await w.coach(true).reconcile();
  assert.equal(w.cfg.provider, 'anthropic');
  await w.coach(false).reconcile();
  assert.equal(w.cfg.provider, 'anthropic');
});

test('no admin yet: waits, then sets up without a restart; off with nothing set up does nothing', async () => {
  const w = await world({}, []);
  const c = w.coach(true);
  await c.reconcile();
  await c.reconcile();
  assert.equal(c.key(), null);
  assert.equal(w.log.lines.filter(l => l.includes('waiting')).length, 1);
  w.users.push({ id: 'u1', name: 'Alex', admin: true, disabled: false });
  await c.reconcile();
  assert.equal(w.cfg.provider, 'compatible');
  const fresh = await world();
  await fresh.coach(false).reconcile();
  assert.equal(fresh.writes.length, 0);
});

test('the option', () => {
  const file = path.join(tmpDir(), 'options.json');
  assert.equal(readCoachOption(file), false);
  fs.writeFileSync(file, '{"coach_uses_home_assistant":true}');
  assert.equal(readCoachOption(file), true);
  assert.equal(resolveOptions({ coach_uses_home_assistant: 'yes' }).resolved, null);
});
