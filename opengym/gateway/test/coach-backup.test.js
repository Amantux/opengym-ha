// The Coach's backup AI (contract §6.3): asked when the first AI gives no answer, and only with
// the person's own yes to it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAiConsent } from '../src/ai-consent.js';
import { createLlmBridge, SYSTEM_PROMPT, TEST_PROMPT } from '../src/llm.js';
import { json, quietLog, request, startGateway, tmpDir, TOKEN } from './helpers/servers.js';

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

const KEY = 'k'.repeat(43);
const ha = [['authorization', `Bearer ${TOKEN}`], ['content-type', 'application/json']];
const app = [['authorization', `Bearer ${KEY}`], ['content-type', 'application/json']];
const FIRST = { entity_id: 'ai_task.first', platform: 'ollama', label: 'First (Ollama)' };
const SPARE = { entity_id: 'ai_task.spare', platform: 'openai_conversation', label: 'Spare (OpenAI)' };
const FIRST_KEY = 'ai_task.first|ollama';
const SPARE_KEY = 'ai_task.spare|openai_conversation';
const REPORT = { entities: [FIRST.entity_id, SPARE.entity_id], backends: [FIRST, SPARE], preferred: FIRST.entity_id, backup: SPARE.entity_id };
const CHAT = { model: 'default', messages: [{ role: 'user', content: `## Payload\n\n\`\`\`json\n${JSON.stringify({ meta: { profile: 'AAAAAAAAAAAAAAAA' } })}\n\`\`\`\n` }] };
const SCHEMA = { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } } };
const FAILED = { error: 'the AI task failed; see the Home Assistant log' };

/** A gateway and a stand-in integration: `answer(job)` -> what it posts back, null for silence. */
async function setup({ answer, agree = [FIRST_KEY, SPARE_KEY], report = REPORT, ...opts }) {
  const consent = createAiConsent({ stateDir: tmpDir('gw-backup-') });
  consent.report(report);
  if (agree) assert.equal(consent.agree('uidA', ...agree), 'ok');
  const log = quietLog();
  const llm = createLlmBridge({ enabled: true, key: () => KEY, holdMs: 100, consent, profileFor: async () => 'uidA', log, ...opts });
  const gw = await startGateway({ llm });
  const jobs = [];
  let stop = false;
  const post = (p, body) => request(gw.url, { method: 'POST', path: p, headers: ha, body: JSON.stringify(body) });
  // The report goes out on a poll, which the gateway holds until work arrives.
  // Keep that poll's answer: a chat that queues its first job while the poll is
  // still held hands the job to it, and dropping the response loses the job
  // (the chat then waits out the first AI's whole timeout).
  const prime = post('/ha/v1/llm/poll', report).then(r => json(r).request ?? null);
  await Promise.race([prime, new Promise(r => setTimeout(r, 150))]);
  const loop = (async () => {
    let job = await prime;
    while (!stop) {
      if (!job) job = json(await post('/ha/v1/llm/poll', report)).request;
      if (!job) continue;
      jobs.push(job);
      const out = await answer(job, consent);
      if (out) await post('/ha/v1/llm/result', { id: job.id, ...out });
      job = null;
    }
  })();
  cleanups.push(async () => { stop = true; await loop; await gw.close(); });
  const chat = async (body = CHAT) => {
    const res = await request(gw.url, { method: 'POST', path: '/ha/llm/v1/chat/completions', headers: app, body: JSON.stringify(body) });
    return { status: res.status, text: json(res).choices?.[0].message.content, message: json(res).error?.message };
  };
  return { consent, chat, jobs, log, asked: () => jobs.map(j => j.model) };
}

test('the first AI answers: the backup is never asked', async () => {
  const s = await setup({ answer: () => ({ text: '{}' }) });
  assert.deepEqual([(await s.chat()).status, s.asked()], [200, ['ai_task.first']]);
  assert.equal(s.jobs[0].timeout, 300, 'half of openGym\'s ten minutes, so the backup has the rest');
});

test('the first AI fails, is gone or is silent: the backup answers, pinned, and the log says so', async () => {
  for (const [out, why] of [[FAILED, /failed/], [{ error: 'gone', kind: 'unavailable' }, /is not available/], [{ error: 'slow', kind: 'timeout' }, /did not answer in time/], [null, /did not answer in time/]]) {
    const s = await setup({ firstMs: 150, graceMs: 50, answer: j => (j.model === 'ai_task.first' ? out : { text: '{"from":"spare"}' }) });
    const r = await s.chat();
    assert.deepEqual([r.status, r.text], [200, '{"from":"spare"}']);
    assert.deepEqual(s.asked(), ['ai_task.first', 'ai_task.spare']);
    assert.deepEqual([s.jobs[1].platform, s.jobs[1].profile, s.jobs[1].instructions], ['openai_conversation', 'uidA', s.jobs[0].instructions]);
    assert.equal(s.log.lines.filter(l => why.test(l) && /asking the backup ai_task\.spare/.test(l)).length, 1);
  }
});

test('no yes to the backup: nothing is sent to it, and the first AI has all the time', async () => {
  const s = await setup({ agree: [FIRST_KEY], answer: () => FAILED });
  assert.equal((await s.chat()).status, 422);
  assert.deepEqual(s.asked(), ['ai_task.first']);
  assert.equal('timeout' in s.jobs[0], false);
});

test('a yes to the backup alone sends nothing anywhere', async () => {
  const s = await setup({ agree: null, answer: () => ({ text: '{}' }) });
  s.consent.report({ ...REPORT, preferred: SPARE.entity_id });
  s.consent.agree('uidA', SPARE_KEY);
  s.consent.report(REPORT);
  await new Promise(r => setTimeout(r, 120));
  assert.equal((await s.chat()).status, 503);
  assert.deepEqual(s.asked(), []);
});

test('withdrawn while the first AI was asked: the backup is not', async () => {
  const s = await setup({ answer: (j, consent) => { consent.withdraw('uidA'); return FAILED; } });
  assert.equal((await s.chat()).status, 422, 'the first AI\'s own failure is reported');
  assert.deepEqual(s.asked(), ['ai_task.first']);
});

test('both fail: final only when neither failure is a passing one', async () => {
  const both = await setup({ answer: () => FAILED });
  assert.equal((await both.chat()).status, 422);
  const away = await setup({ answer: j => (j.model === 'ai_task.first' ? { error: 'gone', kind: 'unavailable' } : FAILED) });
  assert.equal((await away.chat()).status, 503);
  assert.deepEqual(away.asked(), ['ai_task.first', 'ai_task.spare']);
});

test('a repair goes to the AI whose answer it repairs', async () => {
  let spares = 0;
  const s = await setup({ answer: j => (j.model === 'ai_task.first' ? FAILED : { text: ++spares === 1 ? '{"no":1}' : '{"ok":true}' }) });
  assert.equal((await s.chat({ ...CHAT, response_format: SCHEMA })).text, '{"ok":true}');
  assert.deepEqual(s.asked(), ['ai_task.first', 'ai_task.spare', 'ai_task.spare']);
});

test('"Test the Coach" also reaches the backup, with nobody\'s agreement', async () => {
  const s = await setup({ agree: null, answer: j => (j.model === 'ai_task.first' ? FAILED : { text: '{"ok":true}' }) });
  assert.equal((await s.chat({ model: 'default', messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: TEST_PROMPT }] })).status, 200);
});

test('the record: the sheet names both; agreeing covers what was shown, and only that', () => {
  const c = createAiConsent({ stateDir: tmpDir('gw-backup-'), now: () => Date.parse('2026-12-01T10:00:00Z') });
  c.report(REPORT);
  assert.deepEqual(c.view('uidA').backup, { key: SPARE_KEY, label: 'Spare (OpenAI)', consented: false, rejected: false });
  assert.equal(c.agree('uidA', FIRST_KEY, 'ai_task.other|x'), 'changed', 'not the backup the person was shown');
  assert.equal(c.agree('uidA', FIRST_KEY), 'ok');
  assert.deepEqual([c.allows('uidA', null), c.allowsBackup('uidA', null)], [true, false], 'a page that showed no backup agreed to none');
  assert.equal(c.agree('uidA', FIRST_KEY, SPARE_KEY), 'ok');
  assert.deepEqual([c.allowsBackup('uidA', null), c.allowsBackup('uidB', null), c.allowsBackup('uidA', null, FIRST_KEY)], [true, false, false]);
  c.withdraw('uidA');
  assert.deepEqual([c.allows('uidA', null), c.allowsBackup('uidA', null)], [false, false]);
});

test('which one is the backup: never the first one itself, and it stands in when none is preferred', () => {
  const c = createAiConsent({ stateDir: tmpDir('gw-backup-') });
  c.report({ ...REPORT, backup: FIRST.entity_id });
  assert.equal(c.backupFor(null), null);
  assert.equal(c.backupFor('ai_task.spare').entity_id, 'ai_task.first', 'the Coach settings name the other one');
  c.report({ ...REPORT, backup: 'ai_task.unknown' });
  assert.equal(c.backupFor(null), null);
  c.report({ ...REPORT, preferred: null });
  assert.deepEqual([c.backendFor(null).entity_id, c.backupFor(null)], ['ai_task.spare', null]);
});
