// The Home Assistant path's answers (contract §6.3): the add-on checks the shape openGym asked for
// and repairs it through Home Assistant itself, says when an answer was cut off, and fails in a
// way upstream's own classifier calls passing when Home Assistant is only briefly away.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLlmBridge } from '../src/llm.js';
import { json, quietLog, request, startGateway, TOKEN } from './helpers/servers.js';

const UPSTREAM_API_DIR = process.env.UPSTREAM_API_DIR || '/app';
const up = p => import(pathToFileURL(path.join(UPSTREAM_API_DIR, 'coach', p)).href);
const [{ SCHEMAS }, { default: compatible }, { classifyFailure }, { FINAL_FAILURES }] = await Promise.all([
  up('core/schemas.js'), up('core/adapters/compatible.js'), up('core/failure.js'), up('core/due.js'),
]);

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

const KEY = 'k'.repeat(43);
const ha = [['authorization', `Bearer ${TOKEN}`], ['content-type', 'application/json']];
// Everyone has agreed: consent is ai-consent.test.js's.
// Pinned like the real store pins: the named entity, else the preferred one (here ai_task.one).
const AGREED = { allows: () => true, backendFor: m => ({ entity_id: m || 'ai_task.one', platform: 'stub' }), noteModel() {}, report() {} };

/** A bridge and a stand-in for the integration: `answer(job, n)` -> what it posts back. */
async function setup({ answer = null, entities = ['ai_task.one'], ...opts } = {}) {
  const log = quietLog();
  const llm = createLlmBridge({ enabled: true, key: () => KEY, holdMs: 100, consent: AGREED, log, ...opts });
  const gw = await startGateway({ llm });
  const jobs = [];
  let stop = false;
  const post = (p, body) => request(gw.url, { method: 'POST', path: p, headers: ha, body: JSON.stringify(body) });
  const loop = answer && (async () => {
    while (!stop) {
      const { request: job } = json(await post('/ha/v1/llm/poll', { entities }));
      if (!job) continue;
      jobs.push(job);
      const out = await answer(job, jobs.length);
      if (out) await post('/ha/v1/llm/result', { id: job.id, ...out });
    }
  })();
  if (!answer) await post('/ha/v1/llm/poll', { entities });
  cleanups.push(async () => { stop = true; await loop; await gw.close(); });
  // Upstream's own compatible adapter, as openGym's job runner calls it.
  const invoke = (schema, extra = {}) => compatible.invoke({
    cfg: { providerOptions: { compatible: { baseUrl: `${gw.url}/ha/llm` } } },
    env: { OPENAI_COMPAT_API_KEY: KEY },
    model: 'default', prompt: 'Payload', system: 'Rules', schema, retryDelayMs: 1, timeoutMs: 5_000, ...extra,
  });
  return { gw, jobs, log, invoke };
}

const passing = r => classifyFailure({ text: r.stderr, timedOut: r.timedOut, spawnError: r.spawnError });
const DEBRIEF = SCHEMAS.debrief;
const GOOD = '{"coach_contract":1,"summary":"Solid week","score":8}';

test('a valid answer goes back as its JSON object, fence and prose gone, after one round', async () => {
  const s = await setup({ answer: () => ({ text: `Here it is:\n\`\`\`json\n${GOOD}\n\`\`\`` }) });
  const r = await s.invoke(DEBRIEF);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.text), JSON.parse(GOOD));
  assert.equal(s.jobs.length, 1);
  assert.match(s.jobs[0].instructions, /^=== Instructions from openGym ===\n[\s\S]*Rules[\s\S]*\n\n=== Request from openGym ===\nPayload\n\n=== Answer format ===\n/);
});

test('the wrong shape is repaired through Home Assistant: the instructions, the answer and what was wrong', async () => {
  const s = await setup({ answer: (job, n) => ({ text: n === 1 ? '{"coach_contract":1,"summary":"no score"}' : GOOD }) });
  const r = await s.invoke(DEBRIEF);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.text), JSON.parse(GOOD));
  assert.equal(s.jobs.length, 2);
  const repair = s.jobs[1].instructions;
  assert.ok(repair.startsWith(s.jobs[0].instructions), 'the original instructions, whole');
  assert.match(repair, /=== Your previous answer \(rejected\) ===\n\{"coach_contract":1,"summary":"no score"\}/);
  assert.match(repair, /=== Why it was rejected ===\n- \$\.score is required/);
  assert.equal(s.jobs[1].profile, s.jobs[0].profile);
});

test('at most two repairs; none valid: the last answer that was JSON, unchanged, for upstream\'s own round', async () => {
  const s = await setup({ answer: (job, n) => ({ text: n === 3 ? 'sorry, no' : `{"coach_contract":1,"summary":"try ${n}"}` }) });
  const r = await s.invoke(DEBRIEF);
  assert.equal(s.jobs.length, 3);
  assert.equal(r.code, 0);
  assert.equal(r.text, '{"coach_contract":1,"summary":"try 2"}');
});

test('a repair round that fails or runs out of time keeps the answer already in hand', async () => {
  const failed = await setup({ answer: (job, n) => (n === 1 ? { text: '{"coach_contract":1}' } : { error: 'quota' }) });
  assert.equal((await failed.invoke(DEBRIEF)).text, '{"coach_contract":1}');
  // No time left for a repair: none is started.
  const late = await setup({ repairMs: 0, answer: () => ({ text: '{"coach_contract":1}' }) });
  assert.equal((await late.invoke(DEBRIEF)).text, '{"coach_contract":1}');
  assert.equal(late.jobs.length, 1);
});

test('an answer cut off mid-object is finish_reason length, and not repaired', async () => {
  const s = await setup({ answer: () => ({ text: '{"coach_contract":1,"summary":"Three days a we' }) });
  const r = await s.invoke(DEBRIEF);
  assert.equal(s.jobs.length, 1);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cut off at the output limit/, 'upstream read finish_reason length');
  // Merely not JSON (complete words) is not called cut off: upstream gets it and its repair round.
  const words = await setup({ answer: () => ({ text: 'I would rather not.' }) });
  const w = await words.invoke(DEBRIEF);
  assert.deepEqual([w.code, w.text, words.jobs.length], [0, 'I would rather not.', 3]);
});

test('a schema with a keyword the add-on does not check: passed through unchecked, said once', async () => {
  const odd = { type: 'object', properties: { a: { type: 'string', pattern: '^x' } } };
  const s = await setup({ answer: () => ({ text: 'Sure: {"a":"y"}' }) });
  for (let i = 0; i < 2; i++) assert.equal((await s.invoke(odd)).text, 'Sure: {"a":"y"}');
  assert.equal(s.jobs.length, 2, 'no repair rounds');
  assert.equal(s.log.lines.filter(l => /unchecked/.test(l)).length, 1);
});

test('Home Assistant away, no AI Task entity, an entity gone: passing failures to upstream\'s classifier', async () => {
  // Nobody polling at all.
  const llm = createLlmBridge({ enabled: true, key: () => KEY, consent: AGREED });
  const gw = await startGateway({ llm });
  cleanups.push(gw.close);
  const r1 = await compatible.invoke({ cfg: { providerOptions: { compatible: { baseUrl: `${gw.url}/ha/llm` } } }, env: { OPENAI_COMPAT_API_KEY: KEY }, model: 'default', prompt: 'P', system: 'S', schema: DEBRIEF, retryDelayMs: 1 });
  const none = await setup({ entities: [] });
  const r2 = await none.invoke(DEBRIEF);
  const gone = await setup({ answer: () => ({ error: 'that entity is gone', kind: 'unavailable' }) });
  const r3 = await gone.invoke(DEBRIEF);
  for (const r of [r1, r2, r3]) {
    assert.match(r.stderr, /^503 /);
    assert.equal(passing(r), 'outage');
    assert.equal(FINAL_FAILURES.has(passing(r)), false, 'an automatic review is tried again');
  }
  // The adapter's own two retries happened: the integration was asked three times.
  assert.equal(gone.jobs.length, 3);
});

test('Home Assistant timed out: held until upstream itself gives up, so it says "took too long"', async () => {
  const s = await setup({ answerMs: 10_000, answer: () => ({ error: 'the AI task took too long', kind: 'timeout' }) });
  const r = await s.invoke(DEBRIEF, { timeoutMs: 400 });
  assert.equal(r.timedOut, true);
  assert.equal(passing(r), 'timeout');
  assert.equal(FINAL_FAILURES.has('timeout'), false);
  assert.equal(s.jobs.length, 1, 'asked once, not three times');
});

test('what Home Assistant\'s AI refused stays final: another try cannot fix it', async () => {
  const s = await setup({ answer: () => ({ error: 'the model refused' }) });
  const r = await s.invoke(DEBRIEF);
  assert.match(r.stderr, /^422 /);
  assert.equal(passing(r), 'provider');
  assert.equal(FINAL_FAILURES.has('provider'), true);
  assert.equal(s.jobs.length, 1);
});
