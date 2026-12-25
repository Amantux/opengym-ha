// `coach_uses_home_assistant` (contract §6.3): the OpenAI Chat Completions shape openGym's Coach
// speaks, answered by Home Assistant's AI Task entities. Nothing here calls Home Assistant: the
// openGym integration asks this gateway for work (POST /ha/v1/llm/poll) and posts the answer back,
// so no address, TLS setting or Home Assistant token is needed on this side.
//
// Everything is in memory: a restart fails the request in flight, which openGym reports.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { judge, unsupportedIn } from './answer.js';
import { BadRequest, readJsonBody, sendJson } from './json.js';

export const LLM_PATH = '/ha/llm';
// The model name that means "Home Assistant's preferred AI Task entity".
export const DEFAULT_MODEL = 'default';
const ENTITY_ID = /^ai_task\.[a-z0-9_]{1,120}$/;
// Upstream's Coach handle (coach/handle.js: 16 base64url characters) and profile ids.
const HANDLE = /^[A-Za-z0-9_-]{1,64}$/;
const PROFILE_ID = /^[A-Za-z0-9_-]{1,64}$/;
// How upstream's prompt.js buildPromptParts starts the user message: the payload, compact JSON on
// one line, in a fence. Anything else (a test run, an upstream that changed the format) has no
// handle, and the request is then nobody's.
const PAYLOAD_HEAD = '## Payload\n\n```json\n';
const MAX_BODY = 4 * 1024 * 1024;

// Statuses (contract §6.3), chosen for how upstream's compatible adapter sorts them
// (api/coach/core/failure.js classifyFailure, due.js FINAL_FAILURES): a 5xx is `outage`, which
// is passing: an automatic review is tried again after 15 minutes rather than counted as that
// round's review, and the person reads "having an outage. Try again in a little while". The
// adapter also asks again twice, 2 s and 5 s later (http.js RETRY_STATUSES), which is what an
// integration that is reconnecting needs. A 422 without auth, quota or schema words is
// `provider`: final, for what another try cannot fix.
const PASSING = 503;
const FINAL = 422;
const NOT_CONNECTED = 'Home Assistant is not asking for work yet. Check that the openGym integration is set up and up to date (restart Home Assistant after an add-on update), then try again in a minute.';
const NO_AI_TASK = 'Home Assistant has no AI Task entity. Add one of its AI integrations (Settings, Devices & services) with an AI task, on Home Assistant 2025.7 or newer.';
const NO_BACKEND = 'Home Assistant has not said which AI Task entity it would use. Set a preferred one under Settings, System, AI tasks, and keep the openGym integration up to date.';
const NOT_ASKED = 'Home Assistant AI: not agreed to for this profile yet. Open openGym from the Home Assistant sidebar to read where the Coach sends your data, and agree there.';
const OPENGYM_DOWN = 'openGym could not say whose request this is; try again in a minute.';
const TIMED_OUT = 'Home Assistant did not answer in time';

// "Test the Coach" (upstream api/coach/jobs.js testRun): the one request with no profile behind
// it, and nothing of anybody's in it. Matched whole, so nothing else passes as one.
export const TEST_PROMPT = 'Reply with exactly this JSON object and nothing else: {"coach_contract":1,"ok":true}';

// The add-on's own repair rounds for an answer of the wrong shape, before upstream's one.
const MAX_REPAIRS = 2;
const REPAIR_ANSWER_MAX = 4000;
const REPAIR_ERRORS_MAX = 20;

const textOf = content => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(p => (typeof p?.text === 'string' ? p.text : '')).join('') : '');

const LABELS = { system: 'Instructions from openGym', user: 'Request from openGym', assistant: 'Earlier answer' };

/** AI Task takes one block of instructions, and no JSON schema the add-on can rely on: the
 *  messages become labelled sections of text, and the wanted shape is stated in words. The
 *  gateway checks the answer against the schema itself (answer.js). */
export function instructionsFor(body) {
  const sections = (Array.isArray(body?.messages) ? body.messages : [])
    .map(m => ({ role: typeof m?.role === 'string' ? m.role : 'user', text: textOf(m?.content) }))
    .filter(m => m.text)
    .map(m => `=== ${LABELS[m.role] || LABELS.user} ===\n${m.text}`);
  if (!sections.length) return null;
  const format = body.response_format;
  if (format?.type === 'json_schema' && format.json_schema?.schema) {
    sections.push(`=== Answer format ===\nAnswer with one JSON object only, without any other text or code fence, matching this JSON Schema:\n${JSON.stringify(format.json_schema.schema)}`);
  } else if (format?.type === 'json_object') {
    sections.push('=== Answer format ===\nAnswer with one JSON object only, without any other text or code fence.');
  }
  return sections.join('\n\n');
}

/** The same instructions, with the answer that did not have the asked-for shape and why. */
export function repairFor(instructions, judged) {
  const errors = judged.errors.slice(0, REPAIR_ERRORS_MAX).map(e => `- ${String(e).slice(0, 200)}`).join('\n');
  return `${instructions}\n\n=== Your previous answer (rejected) ===\n${String(judged.text).slice(0, REPAIR_ANSWER_MAX)}`
    + `\n\n=== Why it was rejected ===\n${errors}`
    + '\n\nAnswer again: only the corrected JSON object, matching the JSON Schema above.';
}

/** Whether this is upstream's "Test the Coach" request. */
export function isTestRun(body) {
  const asked = (Array.isArray(body?.messages) ? body.messages : []).filter(m => m?.role === 'user');
  return asked.length === 1 && textOf(asked[0].content) === TEST_PROMPT;
}

/** The handle in the payload's `meta.profile` (upstream payload.js build), or null. Only the first
 *  line after the fence is read and parsed whole, so nothing a person typed (a JSON string inside
 *  the payload, the repair round after it) can stand in for it. */
export function handleOf(body) {
  const asked = (Array.isArray(body?.messages) ? body.messages : []).filter(m => m?.role === 'user');
  if (asked.length !== 1) return null;
  const text = textOf(asked[0].content);
  if (!text.startsWith(PAYLOAD_HEAD)) return null;
  const end = text.indexOf('\n', PAYLOAD_HEAD.length);
  if (end < 0 || !text.startsWith('\n```', end)) return null;
  let payload;
  try { payload = JSON.parse(text.slice(PAYLOAD_HEAD.length, end)); } catch { return null; }
  const handle = payload?.meta?.profile;
  return typeof handle === 'string' && HANDLE.test(handle) ? handle : null;
}

const apiError = (res, status, message) => sendJson(res, status, { error: { message } });

/**
 * `key()`: the secret openGym's Coach was given, or null when the option is off.
 * `profileFor(handle)`: the uid of the one enabled profile with that Coach handle, or null; asked
 * once per request, so a profile disabled since is nobody.
 * `consent`: ai-consent.js createAiConsent(); a request of a profile without a current yes is
 * never handed to Home Assistant.
 * `holdMs` / `staleMs` / `answerMs` / `repairMs` are injectable for tests. `answerMs` is longer
 * than upstream's own ten-minute job budget (jobs.js TIMEOUT_MS), so it is upstream that gives up
 * first and says "took too long"; `repairMs` is when the add-on stops starting repair rounds.
 */
export function createLlmBridge({ enabled, key, profileFor = async () => null, consent = null, holdMs = 25_000, staleMs = 60_000, answerMs = 10.5 * 60_000, repairMs = 8 * 60_000, minRepairMs = 30_000, now = () => Date.now(), log = console }) {
  const queue = [];                 // jobs not yet handed to Home Assistant
  const jobs = new Map();           // id -> job, until answered or given up
  const pollers = new Set();        // held polls, waiting for a job
  let entities = [];
  let seenAt = -Infinity;
  const unchecked = new Set();      // schema keywords already logged as not checked

  const connected = () => pollers.size > 0 || now() - seenAt < staleMs;

  function dispatch() {
    while (queue.length && pollers.size) {
      const poller = pollers.values().next().value;
      poller(queue.shift());
    }
  }

  /** One round with Home Assistant: { text } | { error, kind } | { timeout: true } | null when
   *  openGym gave up (`closed`). */
  function ask(job, limitMs, closed) {
    return new Promise(resolve => {
      let settled = false;
      const done = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        closed.off('gone', gone);
        jobs.delete(job.id);
        const at = queue.findIndex(j => j.id === job.id);
        if (at >= 0) queue.splice(at, 1);
        resolve(value);
      };
      const gone = () => done(null);
      const timer = setTimeout(() => done({ timeout: true }), Math.max(0, limitMs));
      if (closed.gone) return done(null);
      closed.on('gone', gone);
      jobs.set(job.id, { done });
      queue.push(job);
      dispatch();
    });
  }

  /** The loopback side openGym's api calls. */
  async function openai(req, res, pathname, peer) {
    const secret = key();
    // Only the api in this container, and only while the option is on. Anyone else finds nothing.
    if (!enabled || !secret || peer !== '127.0.0.1') return sendJson(res, 404, { error: 'not found' });
    const given = Buffer.from(String(req.headers.authorization || ''));
    const want = Buffer.from(`Bearer ${secret}`);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return apiError(res, 401, 'wrong key');

    const route = pathname.slice(LLM_PATH.length);
    const isModels = req.method === 'GET' && route === '/v1/models';
    if (!isModels && !(req.method === 'POST' && route === '/v1/chat/completions')) return sendJson(res, 404, { error: 'not found' });
    if (!connected()) return apiError(res, PASSING, NOT_CONNECTED);
    if (!entities.length) return apiError(res, PASSING, NO_AI_TASK);
    if (isModels) return sendJson(res, 200, { object: 'list', data: [DEFAULT_MODEL, ...entities].map(id => ({ id, object: 'model' })) });

    const started = now();
    let body;
    try { body = await readJsonBody(req, MAX_BODY); } catch (err) {
      if (!(err instanceof BadRequest)) throw err;
      return apiError(res, 413, err.message);
    }
    const instructions = instructionsFor(body);
    const model = typeof body.model === 'string' ? body.model : DEFAULT_MODEL;
    if (!instructions) return apiError(res, FINAL, 'the request has no messages');
    if (model !== DEFAULT_MODEL && !entities.includes(model)) return apiError(res, FINAL, 'that is not one of Home Assistant\'s AI Task entities; pick another in the Coach settings');
    const entity = model === DEFAULT_MODEL ? null : model;
    consent?.noteModel(entity);

    // Whose request this is, from the ORIGINAL request (contract §6.3): for the consent below and
    // for the Home Assistant readings the integration may add. Null when it cannot be told.
    let profile = null;
    const handle = handleOf(body);
    if (handle) {
      try { profile = await profileFor(handle); } catch {
        return res.destroyed ? undefined : apiError(res, PASSING, OPENGYM_DOWN);
      }
      if (typeof profile !== 'string' || !PROFILE_ID.test(profile)) profile = null;
      if (res.destroyed) return; // openGym gave up while that was asked
    }

    // Nothing leaves for Home Assistant without the person's yes to the entity that would answer.
    // Without a consent store nobody has said yes (fail closed); nor has nobody (a null profile).
    if (!isTestRun(body) && !consent?.allows(profile, entity)) {
      if (!consent?.backendFor(entity)) return apiError(res, PASSING, NO_BACKEND);
      return apiError(res, FINAL, NOT_ASKED);
    }

    const format = body.response_format;
    const wantsJson = format?.type === 'json_schema' || format?.type === 'json_object';
    let schema = format?.type === 'json_schema' && format.json_schema?.schema && typeof format.json_schema.schema === 'object' ? format.json_schema.schema : null;
    if (schema) {
      const bad = unsupportedIn(schema);
      if (bad) {
        schema = null;
        if (!unchecked.has(bad)) {
          unchecked.add(bad);
          log.warn(`openGym gateway: Coach: answers are passed on unchecked: the JSON Schema uses ${bad.slice(0, 120)}, which the add-on does not check`);
        }
      }
    }

    // `close` fires once, whichever round is waiting.
    const closed = new EventEmitter();
    res.on('close', () => { closed.gone = true; closed.emit('gone'); });

    const answers = [];
    let text = instructions;
    for (let round = 0; ; round++) {
      const limit = round === 0 ? answerMs - (now() - started) : Math.min(answerMs, repairMs) - (now() - started);
      const outcome = await ask({ id: crypto.randomUUID(), model: entity, instructions: text, profile }, limit, closed);
      if (!outcome) return;
      if (round > 0 && typeof outcome.text !== 'string') break; // a repair that failed: use what there is
      if (outcome.timeout || outcome.kind === 'timeout') {
        // Upstream's own deadline is the one that should end it, so it says "took too long" (a
        // passing failure). Held until then, or until ours.
        await new Promise(resolve => {
          if (closed.gone) return resolve();
          const t = setTimeout(resolve, Math.max(0, answerMs - (now() - started)));
          closed.once('gone', () => { clearTimeout(t); resolve(); });
        });
        if (closed.gone) return;
        return apiError(res, PASSING, TIMED_OUT);
      }
      if (outcome.error) return apiError(res, outcome.kind === 'unavailable' ? PASSING : FINAL, outcome.error);
      const judged = judge(outcome.text, { wantsJson, schema });
      answers.push(judged);
      if (judged.valid || !schema || judged.truncated || round >= MAX_REPAIRS) break;
      if (Math.min(answerMs, repairMs) - (now() - started) < minRepairMs) break;
      text = repairFor(instructions, judged);
    }
    // A valid answer, else the last one that was JSON at all (upstream's repair round can still
    // use it), else the last one.
    const chosen = answers.findLast(a => a.valid) || answers.findLast(a => a.extracted) || answers[answers.length - 1];
    const content = schema && chosen.valid ? JSON.stringify(chosen.value) : chosen.text;
    return sendJson(res, 200, {
      id: crypto.randomUUID(), object: 'chat.completion', model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: chosen.truncated ? 'length' : 'stop' }],
    });
  }

  /** POST /ha/v1/llm/poll {entities, backends, preferred}: held until there is work, or holdMs. */
  async function poll(req, res, body) {
    if (!enabled) return sendJson(res, 200, { enabled: false, request: null });
    entities = (Array.isArray(body?.entities) ? body.entities : []).filter(e => typeof e === 'string' && ENTITY_ID.test(e)).slice(0, 50);
    consent?.report(body);
    seenAt = now();
    const job = await new Promise(resolve => {
      const give = value => {
        clearTimeout(timer);
        pollers.delete(give);
        seenAt = now();
        resolve(value);
      };
      const timer = setTimeout(() => give(null), holdMs);
      res.on('close', () => give(null)); // gone: it must not swallow a job
      pollers.add(give);
      dispatch();
    });
    if (!res.destroyed) sendJson(res, 200, { enabled: true, request: job });
  }

  /** POST /ha/v1/llm/result {id, text} or {id, error, kind?}; kind is 'timeout' or 'unavailable'. */
  async function result(req, res) {
    let body;
    try { body = await readJsonBody(req, MAX_BODY); } catch (err) {
      if (!(err instanceof BadRequest)) throw err;
      return sendJson(res, 400, { error: err.message });
    }
    const job = typeof body?.id === 'string' ? jobs.get(body.id) : undefined;
    if (!job) return sendJson(res, 404, { error: 'no such request' });
    if (typeof body.text === 'string' && body.text) job.done({ text: body.text });
    else {
      const kind = body.kind === 'timeout' || body.kind === 'unavailable' ? body.kind : null;
      job.done({ kind, error: `Home Assistant: ${typeof body.error === 'string' && body.error ? body.error.slice(0, 200) : 'the AI task gave no answer'}` });
    }
    return sendJson(res, 200, {});
  }

  return { openai, poll, result };
}
