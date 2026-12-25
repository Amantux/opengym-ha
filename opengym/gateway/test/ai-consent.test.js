// Consent for the Coach via Home Assistant's AI (contract §6.3): kept per openGym profile and per
// AI Task backend by the gateway, enforced before anything is handed to Home Assistant, and given
// or withdrawn only for the profile ingress names.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AI_CONSENT_PATH, backendsFrom, createAiConsent } from '../src/ai-consent.js';
import { INGRESS_PEER } from '../src/gateway.js';
import { createLlmBridge, TEST_PROMPT } from '../src/llm.js';
import { haSessionStore, json, request, startFakeInternal, startGateway, tmpDir, TOKEN } from './helpers/servers.js';

const UPSTREAM_API_DIR = process.env.UPSTREAM_API_DIR || '/app';
const up = p => import(pathToFileURL(path.join(UPSTREAM_API_DIR, 'coach', p)).href);
const [{ classifyFailure }, { FINAL_FAILURES }] = await Promise.all([up('core/failure.js'), up('core/due.js')]);

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

const KEY = 'k'.repeat(43);
const ha = [['authorization', `Bearer ${TOKEN}`], ['content-type', 'application/json']];
const app = [['authorization', `Bearer ${KEY}`], ['content-type', 'application/json']];
const OPENAI = { entity_id: 'ai_task.openai', platform: 'openai_conversation', label: 'OpenAI AI Task (OpenAI)' };
const OLLAMA = { entity_id: 'ai_task.ollama', platform: 'ollama', label: 'Ollama AI Task (Ollama)' };
const report = (backends, preferred) => ({ entities: backends.map(b => b.entity_id), backends, preferred });

// Upstream's payload, whose meta.profile handle the bridge reads (llm.js handleOf).
const userMessage = handle => `## Payload\n\n\`\`\`json\n${JSON.stringify({ meta: { profile: handle } })}\n\`\`\`\n`;
const chatOf = handle => ({ model: 'default', messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: userMessage(handle) }] });
const OWNERS = { AAAAAAAAAAAAAAAA: 'uidA', BBBBBBBBBBBBBBBB: 'uidB' };

test('the record: per profile, per backend, kept 0600 across restarts, withdrawn', () => {
  const dir = tmpDir('gw-consent-');
  const c = createAiConsent({ stateDir: dir, now: () => Date.parse('2026-12-01T10:00:00Z') });
  c.report(report([OPENAI, OLLAMA], 'ai_task.openai'));
  assert.equal(c.allows('uidA', null), false);
  assert.equal(c.agree('uidA', 'ai_task.ollama|ollama'), false, 'not the backend the person was shown');
  assert.equal(c.agree('uidA', 'ai_task.openai|openai_conversation'), true);
  assert.equal(c.allows('uidA', null), true);
  assert.equal(c.allows('uidB', null), false, 'A\'s yes is not B\'s');
  assert.equal(c.allows(null, null), false, 'nobody never agreed');
  assert.equal(c.allows('uidA', 'ai_task.ollama'), false, 'a yes to OpenAI is not one to Ollama');
  const file = path.join(dir, 'ai-consent.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).profiles.uidA, { consented_at: '2026-12-01T10:00:00.000Z', backend_label: 'OpenAI AI Task (OpenAI)', backend_key: 'ai_task.openai|openai_conversation' });

  const again = createAiConsent({ stateDir: dir });
  again.report(report([OPENAI], 'ai_task.openai'));
  assert.equal(again.allows('uidA', null), true, 'kept');
  again.withdraw('uidA');
  assert.equal(again.allows('uidA', null), false);
  assert.equal(createAiConsent({ stateDir: dir }).view('uidA').record, null);
});

test('another backend asks again: a new preferred entity, or the same entity from another integration', () => {
  const c = createAiConsent({ stateDir: tmpDir('gw-consent-') });
  c.report(report([OPENAI, OLLAMA], 'ai_task.openai'));
  c.agree('uidA', 'ai_task.openai|openai_conversation');
  c.report(report([OPENAI, OLLAMA], 'ai_task.ollama'));
  assert.equal(c.allows('uidA', null), false, 'Home Assistant now prefers another entity');
  assert.equal(c.view('uidA').consented, false);
  assert.equal(c.view('uidA').record.backend_label, 'OpenAI AI Task (OpenAI)', 'and the page can say what the yes was for');
  c.report(report([{ ...OPENAI, platform: 'google_generative_ai_conversation' }], 'ai_task.openai'));
  assert.equal(c.allows('uidA', null), false, 'same entity id, another integration');
  c.report(report([OPENAI], 'ai_task.openai'));
  assert.equal(c.allows('uidA', null), true, 'back to what was agreed to');
  c.report({ entities: ['ai_task.openai'] });
  assert.equal(c.allows('uidA', null), false, 'nothing reported: nothing to have agreed to');
});

test('what a poll reports is cleaned: ids checked, labels one short line', () => {
  assert.deepEqual(backendsFrom({ backends: [
    { entity_id: 'ai_task.ok', platform: 'x', label: 'Line\none\u2028two' },
    { entity_id: 'light.kitchen', platform: 'hue', label: 'no' },
    { entity_id: 'ai_task.ok', platform: 'y', label: 'dup' },
    { entity_id: 'ai_task.bare', platform: 'Bad Platform!' },
  ] }), [
    { entity_id: 'ai_task.ok', platform: 'x', label: 'Line one two' },
    { entity_id: 'ai_task.bare', platform: '', label: 'ai_task.bare' },
  ]);
});

async function gated({ consent = createAiConsent({ stateDir: tmpDir('gw-consent-') }), backends = [OPENAI], pollBody = null } = {}) {
  const llm = createLlmBridge({ enabled: true, key: () => KEY, holdMs: 100, consent, profileFor: async h => OWNERS[h] ?? null });
  const gw = await startGateway({ llm });
  cleanups.push(gw.close);
  const poll = () => request(gw.url, { method: 'POST', path: '/ha/v1/llm/poll', headers: ha, body: JSON.stringify(pollBody || report(backends, backends[0]?.entity_id)) }).then(json);
  const chat = body => request(gw.url, { method: 'POST', path: '/ha/llm/v1/chat/completions', headers: app, body: JSON.stringify(body) });
  await poll();
  /** The status of `body`, and whether Home Assistant was handed anything for it. */
  const send = async body => {
    const held = poll();
    const answer = chat(body);
    const { request: job } = await held;
    if (job) await request(gw.url, { method: 'POST', path: '/ha/v1/llm/result', headers: ha, body: JSON.stringify({ id: job.id, text: '{}' }) });
    const res = await answer;
    return { status: res.status, reached: !!job, message: json(res).error?.message };
  };
  return { consent, send, chat, poll };
}

test('no yes: the request never reaches Home Assistant, and upstream counts it as final', async () => {
  const g = await gated();
  const refused = await g.send(chatOf('AAAAAAAAAAAAAAAA'));
  assert.deepEqual([refused.status, refused.reached], [422, false]);
  // How upstream's compatible adapter would see it (http.js: "<status> <message>").
  const cls = classifyFailure({ text: `${refused.status} ${refused.message}` });
  assert.equal(cls, 'provider');
  assert.equal(FINAL_FAILURES.has(cls), true, 'an automatic review is not retried every 15 minutes against a no');
  g.consent.agree('uidA', 'ai_task.openai|openai_conversation');
  assert.deepEqual(await g.send(chatOf('AAAAAAAAAAAAAAAA')), { status: 200, reached: true, message: undefined });
  const b = await g.send(chatOf('BBBBBBBBBBBBBBBB'));
  assert.deepEqual([b.status, b.reached], [422, false], 'A\'s yes does not unlock B');
});

test('no profile: only upstream\'s "Test the Coach", which carries nobody\'s data', async () => {
  const g = await gated();
  const test_ = { model: 'default', messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: TEST_PROMPT }] };
  assert.deepEqual((await g.send(test_)).reached, true);
  assert.deepEqual((await g.send({ ...test_, messages: [test_.messages[0], { role: 'user', content: `${TEST_PROMPT} and my squat history` }] })).reached, false);
  assert.deepEqual((await g.send(chatOf('CCCCCCCCCCCCCCCC'))).reached, false, 'a handle that is nobody');
});

test('the test prompt is upstream\'s own, word for word', () => {
  const source = fs.readFileSync(path.join(UPSTREAM_API_DIR, 'coach', 'jobs.js'), 'utf8');
  assert.ok(source.includes(`prompt: '${TEST_PROMPT}'`), 'upstream changed "Test the Coach"; update TEST_PROMPT in llm.js');
});

test('no backend reported (an older integration, no preferred entity): passing, and nothing sent', async () => {
  const g = await gated({ pollBody: { entities: ['ai_task.openai'] } });
  g.consent.agree('uidA', 'ai_task.openai|openai_conversation');
  const r = await g.send(chatOf('AAAAAAAAAAAAAAAA'));
  assert.deepEqual([r.status, r.reached], [503, false]);
  assert.match(r.message, /has not said which AI Task entity/);
  assert.equal(classifyFailure({ text: `${r.status} ${r.message}` }), 'outage');
});

/* ---------- the page's routes ---------- */

async function page({ peer = INGRESS_PEER, enabled = true } = {}) {
  const sessions = haSessionStore({ disabled: new Set(['ha-off']) });
  const internal = await startFakeInternal({ 'POST /internal/ha-session': sessions.handler });
  cleanups.push(internal.close);
  const store = createAiConsent({ stateDir: tmpDir('gw-consent-') });
  store.report(report([OPENAI], 'ai_task.openai'));
  const gw = await startGateway({ peer, socketPath: internal.socketPath, aiConsent: { store, enabled } });
  cleanups.push(gw.close);
  const call = (method, haUser, body, extra = []) => request(gw.url, {
    method, path: AI_CONSENT_PATH,
    headers: [...(haUser ? [['x-remote-user-id', haUser]] : []), ...(body ? [['content-type', 'application/json']] : []), ...extra],
    body: body ? JSON.stringify(body) : null,
  });
  return { store, call, sessions };
}

test('the page agrees and withdraws for the ingress user\'s own profile only', async () => {
  const p = await page();
  const first = json(await p.call('GET', 'ha-one'));
  assert.deepEqual(first, { enabled: true, backend: { key: 'ai_task.openai|openai_conversation', label: 'OpenAI AI Task (OpenAI)' }, consented: false, record: null });
  json(await p.call('GET', 'ha-two')); // u2
  const agreed = await p.call('POST', 'ha-one', { action: 'agree', backend_key: first.backend.key, profile: 'u2' });
  assert.equal(agreed.status, 200);
  assert.equal(json(agreed).consented, true);
  assert.equal(p.store.allows('u1', null), true);
  assert.equal(p.store.allows('u2', null), false, 'a profile named in the body is ignored');
  const stale = await p.call('POST', 'ha-two', { action: 'agree', backend_key: 'ai_task.ollama|ollama' });
  assert.equal(stale.status, 409, 'not what the page was shown');
  assert.equal(json(await p.call('POST', 'ha-one', { action: 'withdraw' })).consented, false);
  assert.equal(p.store.allows('u1', null), false);
});

test('the page\'s routes refuse without an ingress identity, from another site, as a form, or disabled', async () => {
  const p = await page();
  assert.equal((await p.call('GET', null)).status, 401);
  assert.equal((await p.call('POST', null, { action: 'withdraw' })).status, 401);
  const key = json(await p.call('GET', 'ha-one')).backend.key;
  assert.equal((await p.call('POST', 'ha-one', { action: 'agree', backend_key: key }, [['sec-fetch-site', 'cross-site']])).status, 403);
  assert.equal((await p.call('POST', 'ha-one', null, [['content-type', 'application/x-www-form-urlencoded']])).status, 403);
  assert.equal((await p.call('GET', 'ha-off')).status, 403);
  assert.equal(p.store.allows('u1', null), false);
  // Not the ingress peer: the route is not there at all (direct access off answers 403 for all).
  const lan = await page({ peer: '192.168.1.20' });
  const r = await lan.call('GET', 'ha-one');
  assert.equal(r.status, 403);
  assert.equal(json(r).consented, undefined);
  // The option off: nothing to agree to.
  const off = await page({ enabled: false });
  const k = json(await off.call('GET', 'ha-one'));
  assert.equal(k.enabled, false);
  assert.equal((await off.call('POST', 'ha-one', { action: 'agree', backend_key: k.backend.key })).status, 400);
});
