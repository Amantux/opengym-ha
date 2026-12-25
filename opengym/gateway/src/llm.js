// `coach_uses_home_assistant` (contract §6.3): the OpenAI Chat Completions shape openGym's Coach
// speaks, answered by Home Assistant's AI Task entities. Nothing here calls Home Assistant: the
// openGym integration asks this gateway for work (POST /ha/v1/llm/poll) and posts the answer back,
// so no address, TLS setting or Home Assistant token is needed on this side.
//
// Everything is in memory: a restart fails the request in flight, which openGym reports.
import crypto from 'node:crypto';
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

const NOT_CONNECTED = 'Home Assistant is not asking for work yet. Check that the openGym integration is set up and up to date (restart Home Assistant after an add-on update), then try again in a minute.';
const NO_AI_TASK = 'Home Assistant has no AI Task entity. Add one of its AI integrations (Settings, Devices & services) with an AI task, on Home Assistant 2025.7 or newer.';

const textOf = content => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(p => (typeof p?.text === 'string' ? p.text : '')).join('') : '');

/** AI Task takes one block of instructions, and no JSON schema: the messages and the wanted shape
 *  become text. openGym validates the answer itself and asks again if the shape is wrong. */
export function instructionsFor(body) {
  const parts = (Array.isArray(body?.messages) ? body.messages : []).map(m => textOf(m?.content)).filter(Boolean);
  if (!parts.length) return null;
  const format = body.response_format;
  if (format?.type === 'json_schema' && format.json_schema?.schema) {
    parts.push(`Answer with one JSON object only, without any other text or code fence, matching this JSON Schema:\n${JSON.stringify(format.json_schema.schema)}`);
  } else if (format?.type === 'json_object') {
    parts.push('Answer with one JSON object only, without any other text or code fence.');
  }
  return parts.join('\n\n');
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
 * once per request, so a profile disabled since is nobody. Any failure is null too.
 * `holdMs` / `staleMs` / `answerMs` are injectable for tests.
 */
export function createLlmBridge({ enabled, key, profileFor = async () => null, holdMs = 25_000, staleMs = 60_000, answerMs = 10 * 60_000, now = () => Date.now() }) {
  const queue = [];                 // jobs not yet handed to Home Assistant
  const jobs = new Map();           // id -> job, until answered or given up
  const pollers = new Set();        // held polls, waiting for a job
  let entities = [];
  let seenAt = -Infinity;

  const connected = () => pollers.size > 0 || now() - seenAt < staleMs;

  function dispatch() {
    while (queue.length && pollers.size) {
      const poller = pollers.values().next().value;
      poller(queue.shift());
    }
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
    // 409, not 503: openGym retries a 503 and shows the last one either way.
    if (!connected()) return apiError(res, 409, NOT_CONNECTED);
    if (!entities.length) return apiError(res, 409, NO_AI_TASK);
    if (isModels) return sendJson(res, 200, { object: 'list', data: [DEFAULT_MODEL, ...entities].map(id => ({ id, object: 'model' })) });

    let body;
    try { body = await readJsonBody(req, MAX_BODY); } catch (err) {
      if (!(err instanceof BadRequest)) throw err;
      return apiError(res, 413, err.message);
    }
    const instructions = instructionsFor(body);
    const model = typeof body.model === 'string' ? body.model : DEFAULT_MODEL;
    if (!instructions) return apiError(res, 422, 'the request has no messages');
    if (model !== DEFAULT_MODEL && !entities.includes(model)) return apiError(res, 422, 'that is not one of Home Assistant\'s AI Task entities; pick another in the Coach settings');

    // Whose request this is, for the Home Assistant readings the integration may add (contract
    // §6.3). Null when it cannot be told; the integration then adds none.
    let profile = null;
    const handle = handleOf(body);
    if (handle) {
      try { profile = await profileFor(handle); } catch { profile = null; }
      if (typeof profile !== 'string' || !PROFILE_ID.test(profile)) profile = null;
      if (res.destroyed) return; // openGym gave up while that was asked
    }

    const id = crypto.randomUUID();
    const outcome = await new Promise(resolve => {
      const done = value => {
        clearTimeout(timer);
        jobs.delete(id);
        const at = queue.findIndex(j => j.id === id);
        if (at >= 0) queue.splice(at, 1);
        resolve(value);
      };
      const timer = setTimeout(() => done({ error: 'Home Assistant did not answer in time' }), answerMs);
      res.on('close', () => done(null)); // openGym gave up
      const job = { id, model: model === DEFAULT_MODEL ? null : model, instructions, profile };
      jobs.set(id, { done });
      queue.push(job);
      dispatch();
    });
    if (!outcome) return;
    // Not a status openGym retries or reshapes the request for: the model was asked once.
    if (outcome.error) return apiError(res, 422, outcome.error);
    return sendJson(res, 200, {
      id, object: 'chat.completion', model,
      choices: [{ index: 0, message: { role: 'assistant', content: outcome.text }, finish_reason: 'stop' }],
    });
  }

  /** POST /ha/v1/llm/poll {entities}: held until there is work, or holdMs. */
  async function poll(req, res, body) {
    if (!enabled) return sendJson(res, 200, { enabled: false, request: null });
    entities = (Array.isArray(body?.entities) ? body.entities : []).filter(e => typeof e === 'string' && ENTITY_ID.test(e)).slice(0, 50);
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

  /** POST /ha/v1/llm/result {id, text} or {id, error}. */
  async function result(req, res) {
    let body;
    try { body = await readJsonBody(req, MAX_BODY); } catch (err) {
      if (!(err instanceof BadRequest)) throw err;
      return sendJson(res, 400, { error: err.message });
    }
    const job = typeof body?.id === 'string' ? jobs.get(body.id) : undefined;
    if (!job) return sendJson(res, 404, { error: 'no such request' });
    if (typeof body.text === 'string' && body.text) job.done({ text: body.text });
    else job.done({ error: `Home Assistant: ${typeof body.error === 'string' && body.error ? body.error.slice(0, 200) : 'the AI task gave no answer'}` });
    return sendJson(res, 200, {});
  }

  return { openai, poll, result };
}
