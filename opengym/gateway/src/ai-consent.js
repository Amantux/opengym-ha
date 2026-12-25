// Consent for "Coach via Home Assistant's AI" (contract §6.3), kept by the gateway and enforced
// by it. openGym asks before anything goes to a cloud AI, but it sees this path as a model on
// 127.0.0.1, a local one, and so never asks. Which service actually answers is Home Assistant's
// AI Task entity, which may well be a cloud one. So the add-on asks, per openGym profile, naming
// that entity, and a Coach request of a profile without a current yes is never handed to Home
// Assistant.
//
// The integration says with every poll which AI Task entities it would use and which one is
// Home Assistant's preferred one (`backends`, `preferred`). A yes is for one entity of one
// integration: point Home Assistant at another and the question is asked again. A profile keeps
// a yes per backend, so agreeing to one never removes another.
//
// State: <stateDir>/ai-consent.json, 0600, { version: 2, asked: <entity id> | null, profiles:
// { <uid>: { <backend key>: { consented_at, backend_label } } } }. `asked` is the entity the
// Coach last asked for (null: the preferred one), kept so the page names the right one after a
// restart. The first shape ({ profiles: { <uid>: { consented_at, backend_label, backend_key } } })
// is read as one yes per profile.
import fs from 'node:fs';
import path from 'node:path';
import { BadRequest, readJsonBody, sendJson } from './json.js';

const ENTITY_ID = /^ai_task\.[a-z0-9_]{1,120}$/;
const PLATFORM = /^[a-z0-9_]{1,64}$/;
const PROFILE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_BACKENDS = 50;
// A label is shown on a page and written to a file: one line, printable, short.
const clean = s => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

/** The backends a poll reports, kept only when well-formed: [{ entity_id, platform, label }]. */
export function backendsFrom(body) {
  const out = [];
  for (const b of Array.isArray(body?.backends) ? body.backends : []) {
    if (out.length >= MAX_BACKENDS) break;
    if (!b || typeof b.entity_id !== 'string' || !ENTITY_ID.test(b.entity_id)) continue;
    const platform = typeof b.platform === 'string' && PLATFORM.test(b.platform) ? b.platform : '';
    const label = typeof b.label === 'string' && clean(b.label) ? clean(b.label) : b.entity_id;
    if (!out.some(x => x.entity_id === b.entity_id)) out.push({ entity_id: b.entity_id, platform, label });
  }
  return out;
}

/** The key a yes is for: the entity and the integration that provides it. */
export const backendKey = b => `${b.entity_id}|${b.platform}`;

const KEY_SHAPE = /^ai_task\.[a-z0-9_]{1,120}\|[a-z0-9_]{0,64}$/;
const isYes = r => !!r && typeof r === 'object' && typeof r.consented_at === 'string' && typeof r.backend_label === 'string';

/** The saved state, either shape, as { asked, profiles: { uid: { key: yes } } }; bad entries out. */
export function readState(read) {
  const out = { asked: null, profiles: {} };
  if (!read || typeof read !== 'object' || !read.profiles || typeof read.profiles !== 'object') return out;
  if (typeof read.asked === 'string' && ENTITY_ID.test(read.asked)) out.asked = read.asked;
  for (const [uid, r] of Object.entries(read.profiles)) {
    if (!PROFILE_ID.test(uid) || !r || typeof r !== 'object') continue;
    const yes = {};
    if (read.version === 2) {
      for (const [key, y] of Object.entries(r)) if (KEY_SHAPE.test(key) && isYes(y)) yes[key] = { consented_at: y.consented_at, backend_label: y.backend_label };
    } else if (typeof r.backend_key === 'string' && KEY_SHAPE.test(r.backend_key) && isYes(r)) {
      yes[r.backend_key] = { consented_at: r.consented_at, backend_label: r.backend_label };
    }
    if (Object.keys(yes).length) out.profiles[uid] = yes;
  }
  return out;
}

export function createAiConsent({ stateDir, now = () => Date.now(), log = console }) {
  const file = path.join(stateDir, 'ai-consent.json');
  let state = { asked: null, profiles: {} };
  try {
    state = readState(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    // None yet is normal; anything else means nobody has consented until it is asked again.
    if (err.code !== 'ENOENT') log.warn('openGym gateway: Coach consent: the saved answers could not be read; everyone is asked again');
  }
  let backends = [];
  let preferred = null;
  let unsaved = false; // the last write failed: what is in memory is the truth, and is written next
  const listeners = new Set();
  const changed = () => { for (const fn of listeners) { try { fn(); } catch (err) { log.error('openGym gateway: Coach consent: a listener failed', err); } } };

  /** Writes the whole state; false (and logged) when it could not. */
  function save() {
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 2, ...state }) + '\n', { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      if (unsaved) log.log('openGym gateway: Coach consent: saved again');
      unsaved = false;
      return true;
    } catch {
      if (!unsaved) log.warn('openGym gateway: Coach consent: the answers could not be saved; they are kept in memory and written again on the next change');
      unsaved = true;
      return false;
    }
  }

  /** The backend a request for `model` (null: Home Assistant's preferred one) goes to, or null. */
  function backendFor(model) {
    const id = model || preferred;
    return (id && backends.find(b => b.entity_id === id)) || null;
  }

  const yesOf = uid => (typeof uid === 'string' && PROFILE_ID.test(uid) && Object.hasOwn(state.profiles, uid) ? state.profiles[uid] : {});
  const latest = yes => Object.values(yes).sort((a, b) => (a.consented_at < b.consented_at ? 1 : -1))[0] || null;

  return {
    /** From each poll. Listeners hear about it when where a request would go has changed. */
    report(body) {
      const before = JSON.stringify([backends, preferred]);
      backends = backendsFrom(body);
      const p = body?.preferred;
      preferred = typeof p === 'string' && backends.some(b => b.entity_id === p) ? p : null;
      if (unsaved) save();
      if (JSON.stringify([backends, preferred]) !== before) changed();
    },
    backendFor,
    /** `fn()` after anything that can turn a yes into a no: a new backend, a withdrawal. */
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** From each Coach request: the model it named, null for the preferred entity. */
    noteModel(model) {
      const next = typeof model === 'string' && ENTITY_ID.test(model) ? model : null;
      if (next === state.asked) return;
      state = { ...state, asked: next };
      save();
    },
    /** Whether `uid` has said yes to the backend a request for `model` goes to now and, with
     *  `key`, whether that is still the backend `key` names. A null uid never has. */
    allows(uid, model, key) {
      const backend = backendFor(model);
      if (!backend || (key !== undefined && key !== backendKey(backend))) return false;
      return Object.hasOwn(yesOf(uid), backendKey(backend));
    },
    /** Profiles with at least one yes, for the log. */
    count: () => Object.keys(state.profiles).length,
    /** What the page shows `uid` about the backend a Coach request would go to now. */
    view(uid) {
      const backend = backendFor(state.asked);
      const yes = yesOf(uid);
      const mine = backend && Object.hasOwn(yes, backendKey(backend)) ? yes[backendKey(backend)] : null;
      const r = mine || latest(yes);
      return {
        backend: backend ? { key: backendKey(backend), label: backend.label } : null,
        consented: !!mine,
        record: r ? { consented_at: r.consented_at, backend_label: r.backend_label } : null,
      };
    },
    /** A yes for the backend the person was shown (`key`). -> 'ok' | 'changed' | 'unsaved'. */
    agree(uid, key) {
      const backend = backendFor(state.asked);
      if (!PROFILE_ID.test(uid) || !backend || key !== backendKey(backend)) return 'changed';
      const before = state;
      state = { ...state, profiles: { ...state.profiles, [uid]: { ...yesOf(uid), [key]: { consented_at: new Date(now()).toISOString(), backend_label: backend.label } } } };
      if (save()) return 'ok';
      state = before; // never a yes that is not on disk
      return 'unsaved';
    },
    /** Every yes of `uid`, at once in memory whatever the disk says. -> 'ok' | 'unsaved'. */
    withdraw(uid) {
      if (!Object.hasOwn(state.profiles, uid)) return unsaved && !save() ? 'unsaved' : 'ok';
      const { [uid]: _gone, ...rest } = state.profiles;
      state = { ...state, profiles: rest };
      changed();
      return save() ? 'ok' : 'unsaved';
    },
  };
}

// The page script's routes (web/ha-ai-consent.js), served by the gateway for the caller's own
// profile: the Home Assistant user ingress names, or with direct access the openGym session's.
// Never one the browser names.
export const AI_CONSENT_PATH = '/og-ha/v1/coach-consent';

/** GET: what to show. POST {action: 'agree', backend_key} or {action: 'withdraw'}. */
const sameHost = (origin, host) => { try { return new URL(origin).host === String(host || ''); } catch { return false; } };
const UNSAVED = { error: 'Could not save your answer; try again.' };

/** GET: what to show. POST {action: 'agree', backend_key} or {action: 'withdraw'}. `uid` is the
 *  caller's own profile, from ingress or (direct access) its own openGym session. */
export async function aiConsentRoute(req, res, uid, { store, enabled }) {
  const show = () => ({ enabled: !!enabled, ...store.view(uid) });
  if (req.method === 'GET') return sendJson(res, 200, show());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  // A form or a request from another site cannot send this: JSON only (a cross-origin JSON POST
  // needs a preflight nobody answers), a browser that says where it came from must say here,
  // and without Sec-Fetch-Site (an older browser) an Origin, when sent, must be this host.
  const site = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))
    || (site !== undefined && site !== 'same-origin')
    || (site === undefined && origin !== undefined && !sameHost(origin, req.headers.host))) {
    req.resume();
    return sendJson(res, 403, { error: 'refused' });
  }
  let body;
  try { body = await readJsonBody(req); } catch (err) {
    if (!(err instanceof BadRequest)) throw err;
    return sendJson(res, 400, { error: err.message });
  }
  if (body?.action === 'withdraw') {
    if (store.withdraw(uid) !== 'ok') return sendJson(res, 500, { ...UNSAVED, ...show() });
    return sendJson(res, 200, show());
  }
  if (body?.action === 'agree' && enabled) {
    const out = store.agree(uid, typeof body.backend_key === 'string' ? body.backend_key : '');
    if (out === 'changed') return sendJson(res, 409, { error: 'Home Assistant now uses another AI; read the new one first', ...show() });
    if (out !== 'ok') return sendJson(res, 500, { ...UNSAVED, ...show() });
    return sendJson(res, 200, show());
  }
  return sendJson(res, 400, { error: 'unknown action' });
}
