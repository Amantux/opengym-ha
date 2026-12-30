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
import { createLlmBridge, isTestRun, SYSTEM_PROMPT, TEST_PROMPT } from '../src/llm.js';
import { haSessionStore, json, quietLog, request, startFakeApi, startFakeInternal, startGateway, tmpDir, TOKEN } from './helpers/servers.js';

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
  assert.equal(c.agree('uidA', 'ai_task.ollama|ollama'), 'changed', 'not the backend the person was shown');
  assert.equal(c.agree('uidA', 'ai_task.openai|openai_conversation'), 'ok');
  assert.equal(c.allows('uidA', null), true);
  assert.equal(c.allows('uidB', null), false, 'A\'s yes is not B\'s');
  assert.equal(c.allows(null, null), false, 'nobody never agreed');
  assert.equal(c.allows('uidA', 'ai_task.ollama'), false, 'a yes to OpenAI is not one to Ollama');
  assert.equal(c.allows('uidA', null, 'ai_task.ollama|ollama'), false, 'nor is a job named for another backend');
  const file = path.join(dir, 'ai-consent.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).profiles.uidA, { 'ai_task.openai|openai_conversation': { consented_at: '2026-12-01T10:00:00.000Z', backend_label: 'OpenAI AI Task (OpenAI)' } });

  const again = createAiConsent({ stateDir: dir });
  again.report(report([OPENAI], 'ai_task.openai'));
  assert.equal(again.allows('uidA', null), true, 'kept');
  assert.equal(again.withdraw('uidA'), 'ok');
  assert.equal(again.allows('uidA', null), false);
  assert.equal(createAiConsent({ stateDir: dir }).view('uidA').record, null);
});

test('the first file shape is read as one yes per profile', () => {
  const dir = tmpDir('gw-consent-');
  fs.writeFileSync(path.join(dir, 'ai-consent.json'), JSON.stringify({ profiles: { uidA: { consented_at: '2026-12-01T10:00:00.000Z', backend_label: 'OpenAI AI Task (OpenAI)', backend_key: 'ai_task.openai|openai_conversation' }, 'bad/id': { consented_at: 'x', backend_label: 'y', backend_key: 'ai_task.x|y' } } }));
  const c = createAiConsent({ stateDir: dir });
  c.report(report([OPENAI], 'ai_task.openai'));
  assert.equal(c.allows('uidA', null), true);
  assert.equal(c.count(), 1);
});

test('after a restart the sheet names the entity the Coach is set to, and a second yes keeps the first', () => {
  const dir = tmpDir('gw-consent-');
  const c = createAiConsent({ stateDir: dir });
  c.report(report([OPENAI, OLLAMA], 'ai_task.openai'));
  c.noteModel('ai_task.ollama'); // the Coach settings name Ollama, not the preferred OpenAI
  assert.equal(c.view('uidA').backend.key, 'ai_task.ollama|ollama');
  assert.equal(c.agree('uidA', 'ai_task.ollama|ollama'), 'ok');

  const restarted = createAiConsent({ stateDir: dir });
  restarted.report(report([OPENAI, OLLAMA], 'ai_task.openai'));
  const v = restarted.view('uidA');
  assert.deepEqual([v.backend.key, v.consented], ['ai_task.ollama|ollama', true], 'not "another AI"');
  assert.equal(restarted.allows('uidA', 'ai_task.ollama'), true);
  // The Coach moves to the preferred entity, and A agrees to that too: Ollama's yes stays.
  restarted.noteModel(null);
  assert.equal(restarted.agree('uidA', 'ai_task.openai|openai_conversation'), 'ok');
  assert.equal(restarted.allows('uidA', 'ai_task.ollama'), true);
  assert.equal(restarted.allows('uidA', null), true);
});

test('a withdrawal that cannot be saved still refuses at once, says so, and is written on the next change', () => {
  const dir = tmpDir('gw-consent-');
  const c = createAiConsent({ stateDir: dir, log: { log() {}, warn() {}, error() {} } });
  c.report(report([OPENAI], 'ai_task.openai'));
  assert.equal(c.agree('uidA', 'ai_task.openai|openai_conversation'), 'ok');
  const tmp = path.join(dir, 'ai-consent.json.tmp');
  fs.mkdirSync(tmp); // the next write cannot happen
  assert.equal(c.withdraw('uidA'), 'unsaved');
  assert.equal(c.allows('uidA', null), false, 'refused in memory');
  assert.equal(c.agree('uidB', 'ai_task.openai|openai_conversation'), 'unsaved', 'never a yes that is not on disk');
  assert.equal(c.allows('uidB', null), false);
  fs.rmdirSync(tmp);
  c.report(report([OPENAI], 'ai_task.openai')); // the next poll writes it
  const read = createAiConsent({ stateDir: dir });
  read.report(report([OPENAI], 'ai_task.openai'));
  assert.equal(read.allows('uidA', null), false, 'the withdrawal reached the disk');
});

test('a no is kept per backend, sends nothing, and gives way to a later yes', () => {
  const dir = tmpDir('gw-consent-');
  const c = createAiConsent({ stateDir: dir });
  let changes = 0;
  c.onChange(() => { changes += 1; });
  c.report({ ...report([OPENAI, OLLAMA], 'ai_task.openai'), backup: 'ai_task.ollama' });
  changes = 0;
  const [first, second] = ['ai_task.openai|openai_conversation', 'ai_task.ollama|ollama'];
  assert.equal(c.reject('uidA', 'ai_task.other|x'), 'changed', 'not the backend the person was shown');
  assert.equal(c.reject('uidA', null, null), 'changed', 'a no to nothing');
  assert.equal(c.reject('uidA', first, second), 'ok');
  assert.equal(changes, 0, 'nothing that was allowed stopped being so');
  let v = createAiConsent({ stateDir: dir });
  v.report({ ...report([OPENAI, OLLAMA], 'ai_task.openai'), backup: 'ai_task.ollama' });
  assert.deepEqual([v.view('uidA').rejected, v.view('uidA').backup.rejected, v.view('uidB').rejected], [true, true, false], 'kept, and only for A');
  assert.equal(v.allows('uidA', null), false);
  assert.equal(v.count(), 0, 'not counted as agreed');

  // A yes replaces it; then a no to the backup alone leaves the first AI on.
  assert.equal(c.agree('uidA', first, second), 'ok');
  assert.deepEqual([c.view('uidA').consented, c.view('uidA').rejected, c.view('uidA').backup.rejected], [true, false, false]);
  assert.equal(c.reject('uidA', null, second), 'ok');
  assert.equal(changes, 1, 'the bridge hears that a yes is gone');
  assert.deepEqual([c.allows('uidA', null), c.allowsBackup('uidA', null)], [true, false]);
  assert.equal(c.view('uidA').backup.rejected, true);

  // Another AI is another question; withdrawing leaves the ones of now switched off.
  c.report(report([OPENAI, OLLAMA, { entity_id: 'ai_task.new', platform: 'x', label: 'New' }], 'ai_task.new'));
  assert.equal(c.view('uidA').rejected, false, 'asked about the new one');
  c.report(report([OPENAI], 'ai_task.openai'));
  assert.equal(c.withdraw('uidA'), 'ok');
  assert.deepEqual([c.view('uidA').consented, c.view('uidA').rejected], [false, true]);
});

test('a no that cannot be saved still refuses at once', () => {
  const dir = tmpDir('gw-consent-');
  const c = createAiConsent({ stateDir: dir, log: { log() {}, warn() {}, error() {} } });
  c.report(report([OPENAI], 'ai_task.openai'));
  c.agree('uidA', 'ai_task.openai|openai_conversation');
  fs.mkdirSync(path.join(dir, 'ai-consent.json.tmp'));
  assert.equal(c.reject('uidA', 'ai_task.openai|openai_conversation'), 'unsaved');
  assert.equal(c.allows('uidA', null), false);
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

async function gated({ consent = createAiConsent({ stateDir: tmpDir('gw-consent-') }), backends = [OPENAI], pollBody = null, log = quietLog() } = {}) {
  const llm = createLlmBridge({ enabled: true, key: () => KEY, holdMs: 100, consent, profileFor: async h => OWNERS[h] ?? null, log });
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
  const result = body => request(gw.url, { method: 'POST', path: '/ha/v1/llm/result', headers: ha, body: JSON.stringify(body) });
  const pollWith = b => request(gw.url, { method: 'POST', path: '/ha/v1/llm/poll', headers: ha, body: JSON.stringify(b) }).then(json);
  return { consent, send, chat, poll, pollWith, result, log };
}

test('no yes: the request never reaches Home Assistant; passing for upstream, and logged by profile id', async () => {
  const g = await gated();
  const refused = await g.send(chatOf('AAAAAAAAAAAAAAAA'));
  assert.deepEqual([refused.status, refused.reached], [503, false]);
  // How upstream's compatible adapter would see it (http.js: "<status> <message>").
  const cls = classifyFailure({ text: `${refused.status} ${refused.message}` });
  assert.equal(cls, 'outage');
  assert.equal(FINAL_FAILURES.has(cls), false, 'an automatic review runs again once the person agrees');
  assert.deepEqual(g.log.lines.filter(l => /not sent/.test(l)), ['openGym gateway: Coach: a request of profile uidA was not sent to Home Assistant\'s AI: that profile has not agreed to it yet (it is asked when it opens the Coach)']);
  await g.send(chatOf('AAAAAAAAAAAAAAAA'));
  assert.equal(g.log.lines.filter(l => /not sent/.test(l)).length, 1, 'once an hour per profile, not per retry');
  assert.equal(g.consent.agree('uidA', 'ai_task.openai|openai_conversation'), 'ok');
  assert.deepEqual(await g.send(chatOf('AAAAAAAAAAAAAAAA')), { status: 200, reached: true, message: undefined });
  const b = await g.send(chatOf('BBBBBBBBBBBBBBBB'));
  assert.deepEqual([b.status, b.reached], [503, false], 'A\'s yes does not unlock B');
});

test('a job names the entity agreed to, never "the preferred one"', async () => {
  const g = await gated({ backends: [OLLAMA, OPENAI] });
  g.consent.agree('uidA', 'ai_task.ollama|ollama');
  const held = g.poll();
  const answer = g.chat(chatOf('AAAAAAAAAAAAAAAA'));
  const { request: job } = await held;
  assert.deepEqual([job.model, job.platform], ['ai_task.ollama', 'ollama']);
  await g.result({ id: job.id, text: '{}' });
  assert.equal((await answer).status, 200);
});

test('Home Assistant prefers another entity while a job waits: the job never leaves', async () => {
  const g = await gated({ backends: [OLLAMA, OPENAI] });
  g.consent.agree('uidA', 'ai_task.ollama|ollama');
  // Nobody is polling right now (the last poll ended a moment ago): the job waits in the queue.
  const answer = g.chat(chatOf('AAAAAAAAAAAAAAAA'));
  await new Promise(r => setTimeout(r, 50));
  const next = await g.pollWith(report([OLLAMA, OPENAI], 'ai_task.openai'));
  assert.equal(next.request, null, 'not handed to Home Assistant');
  const res = await answer;
  assert.equal(res.status, 503);
});

test('a withdrawal while waiting drops the job, and one during a repair stops the repair', async () => {
  const consent = createAiConsent({ stateDir: tmpDir('gw-consent-') });
  const g = await gated({ consent });
  consent.agree('uidA', 'ai_task.openai|openai_conversation');
  const queued = g.chat(chatOf('AAAAAAAAAAAAAAAA'));
  await new Promise(r => setTimeout(r, 50));
  consent.withdraw('uidA');
  assert.equal((await queued).status, 503, 'answered at once, without waiting for a poll');
  assert.equal((await g.poll()).request, null);

  // A repair round: the first answer has the wrong shape, then the person withdraws.
  consent.agree('uidA', 'ai_task.openai|openai_conversation');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const body = { ...chatOf('AAAAAAAAAAAAAAAA'), response_format: { type: 'json_schema', json_schema: { name: 'x', schema } } };
  const held = g.poll();
  const answer = g.chat(body);
  const { request: first } = await held;
  consent.withdraw('uidA');
  const repairPoll = g.poll();
  await g.result({ id: first.id, text: '{"nope":1}' });
  assert.equal((await repairPoll).request, null, 'the payload is not sent again');
  const res = await answer;
  assert.equal(res.status, 200, 'what came back before the withdrawal is the answer');
  assert.equal(json(res).choices[0].message.content, '{"nope":1}');
});

test('no profile: only upstream\'s "Test the Coach", which carries nobody\'s data', async () => {
  const g = await gated();
  const test_ = { model: 'default', messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: TEST_PROMPT }] };
  const user = test_.messages[1];
  assert.equal((await g.send(test_)).reached, true);
  assert.equal((await g.send({ ...test_, messages: [user] })).reached, true, 'no system message at all');
  assert.equal((await g.send({ ...test_, messages: [test_.messages[0], { role: 'user', content: `${TEST_PROMPT} and my squat history` }] })).reached, false);
  assert.equal((await g.send({ ...test_, messages: [{ role: 'system', content: `${SYSTEM_PROMPT} Here is Alex's training: ...` }, user] })).reached, false, 'another system prompt');
  assert.equal((await g.send({ ...test_, messages: [...test_.messages, { role: 'assistant', content: 'my squat history' }] })).reached, false, 'an assistant message');
  assert.equal((await g.send({ ...test_, messages: [test_.messages[0], test_.messages[0], user] })).reached, false, 'two system messages');
  assert.deepEqual((await g.send(chatOf('CCCCCCCCCCCCCCCC'))).reached, false, 'a handle that is nobody');
});

test('the test prompt and system prompt are upstream\'s own, word for word', async () => {
  const source = fs.readFileSync(path.join(UPSTREAM_API_DIR, 'coach', 'jobs.js'), 'utf8');
  assert.ok(source.includes(`prompt: '${TEST_PROMPT}'`), 'upstream changed "Test the Coach"; update TEST_PROMPT in llm.js');
  assert.equal(SYSTEM_PROMPT, (await up('core/system-prompt.js')).SYSTEM_PROMPT);
  // And testRun passes no system part, so the compatible adapter sends exactly that one.
  const { compatibleSpec } = await up('core/adapters/compatible.js');
  const sent = compatibleSpec.body({ model: 'default', prompt: TEST_PROMPT, system: null, schema: null, maxTokens: 1, base: 'http://x' });
  assert.equal(isTestRun(sent), true);
});

test('no backend reported (an older integration, no preferred entity): passing, nothing sent, and which it is', async () => {
  for (const [pollBody, says] of [
    [{ entities: ['ai_task.openai'] }, /older openGym integration.*Restart Home Assistant/],
    [report([OPENAI], null), /has not said which AI Task entity/],
  ]) {
    const g = await gated({ pollBody });
    g.consent.agree('uidA', 'ai_task.openai|openai_conversation');
    const r = await g.send(chatOf('AAAAAAAAAAAAAAAA'));
    assert.deepEqual([r.status, r.reached], [503, false]);
    assert.match(r.message, says);
    assert.equal(classifyFailure({ text: `${r.status} ${r.message}` }), 'outage');
  }
});

/* ---------- the page's routes ---------- */

async function page({ peer = INGRESS_PEER, enabled = true } = {}) {
  const sessions = haSessionStore({ disabled: new Set(['ha-off']) });
  const internal = await startFakeInternal({ 'POST /internal/ha-session': sessions.handler });
  cleanups.push(internal.close);
  const dir = tmpDir('gw-consent-');
  const store = createAiConsent({ stateDir: dir, log: { log() {}, warn() {}, error() {} } });
  store.report(report([OPENAI], 'ai_task.openai'));
  const gw = await startGateway({ peer, socketPath: internal.socketPath, aiConsent: { store, enabled } });
  cleanups.push(gw.close);
  const call = (method, haUser, body, extra = []) => request(gw.url, {
    method, path: AI_CONSENT_PATH,
    headers: [...(haUser ? [['x-remote-user-id', haUser]] : []), ...(body ? [['content-type', 'application/json']] : []), ...extra],
    body: body ? JSON.stringify(body) : null,
  });
  return { store, call, sessions, dir };
}

test('the page agrees and withdraws for the ingress user\'s own profile only', async () => {
  const p = await page();
  const first = json(await p.call('GET', 'ha-one'));
  assert.deepEqual(first, { enabled: true, backend: { key: 'ai_task.openai|openai_conversation', label: 'OpenAI AI Task (OpenAI)' }, backup: null, outdated: false, consented: false, rejected: false, record: null });
  json(await p.call('GET', 'ha-two')); // u2
  assert.equal(json(await p.call('POST', 'ha-one', { action: 'reject', backend_key: first.backend.key })).rejected, true);
  assert.equal(json(await p.call('GET', 'ha-two')).rejected, false);
  assert.equal((await p.call('POST', 'ha-one', { action: 'reject' })).status, 409, 'a no to nothing');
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

test('direct access: the profile is the openGym session\'s own, from its cookie alone', async () => {
  const api = await startFakeApi({
    'GET /api/me': async req => (req.headers.cookie === 'gym_session=alex' ? [200, { user: { id: 'uAlex' } }] : [401, { error: 'no' }]),
  });
  cleanups.push(api.close);
  const store = createAiConsent({ stateDir: tmpDir('gw-consent-') });
  store.report(report([OPENAI], 'ai_task.openai'));
  const gw = await startGateway({ peer: '192.168.1.20', config: { directAccess: true, apiUrl: api.url }, aiConsent: { store, enabled: true } });
  cleanups.push(gw.close);
  const call = (method, headers, body) => request(gw.url, { method, path: AI_CONSENT_PATH, headers: [...(body ? [['content-type', 'application/json']] : []), ...headers], body: body ? JSON.stringify(body) : null });
  assert.equal((await call('GET', [['x-remote-user-id', 'ha-one']])).status, 401, 'an ingress header from the LAN names nobody');
  assert.equal((await call('GET', [['cookie', 'gym_session=sam']])).status, 401);
  const key = json(await call('GET', [['cookie', 'gym_session=alex']])).backend.key;
  const forged = await call('POST', [['cookie', 'gym_session=alex'], ['origin', 'https://evil.example']], { action: 'agree', backend_key: key });
  assert.equal(forged.status, 403, 'another site, by its Origin (no Sec-Fetch-Site)');
  const ok = await call('POST', [['cookie', 'gym_session=alex'], ['sec-fetch-site', 'same-origin']], { action: 'agree', backend_key: key });
  assert.equal(ok.status, 200);
  assert.equal(store.allows('uAlex', null), true);
  assert.deepEqual(api.calls.filter(c => c.key === 'GET /api/me').map(c => c.headers.authorization), [undefined, undefined, undefined, undefined], 'only the cookie is passed on');
  // Direct access off: not there.
  const closed = await startGateway({ peer: '192.168.1.20', config: { directAccess: false, apiUrl: api.url }, aiConsent: { store, enabled: true } });
  cleanups.push(closed.close);
  assert.equal((await request(closed.url, { path: AI_CONSENT_PATH, headers: [['cookie', 'gym_session=alex']] })).status, 403);
});

test('a withdrawal the add-on could not save is a 500 that says so, never a success', async () => {
  const p = await page();
  const key = json(await p.call('GET', 'ha-one')).backend.key;
  assert.equal((await p.call('POST', 'ha-one', { action: 'agree', backend_key: key })).status, 200);
  const dir = p.dir;
  fs.mkdirSync(path.join(dir, 'ai-consent.json.tmp'));
  const r = await p.call('POST', 'ha-one', { action: 'withdraw' });
  assert.equal(r.status, 500);
  assert.equal(json(r).error, 'Could not save your answer; try again.');
  assert.equal(json(r).consented, false, 'and the Coach already stopped sending');
  assert.equal(p.store.allows('u1', null), false);
});
