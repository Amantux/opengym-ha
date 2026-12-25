// Consent for "Coach via Home Assistant's AI" (contract §6.3), kept by the gateway and enforced
// by it. openGym asks before anything goes to a cloud AI, but it sees this path as a model on
// 127.0.0.1, a local one, and so never asks. Which service actually answers is Home Assistant's
// AI Task entity, which may well be a cloud one. So the add-on asks, per openGym profile, naming
// that entity, and a Coach request of a profile without a current yes is never handed to Home
// Assistant.
//
// The integration says with every poll which AI Task entities it would use and which one is
// Home Assistant's preferred one (`backends`, `preferred`). A yes is for one entity of one
// integration: point Home Assistant at another and the question is asked again.
//
// State: <stateDir>/ai-consent.json, 0600, { profiles: { <uid>: { consented_at, backend_label,
// backend_key } } }.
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

export function createAiConsent({ stateDir, now = () => Date.now(), log = console }) {
  const file = path.join(stateDir, 'ai-consent.json');
  let state = { profiles: {} };
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (read && typeof read.profiles === 'object' && read.profiles) state = { profiles: read.profiles };
  } catch (err) {
    // None yet is normal; anything else means nobody has consented until it is asked again.
    if (err.code !== 'ENOENT') log.warn('openGym gateway: Coach consent: the saved answers could not be read; everyone is asked again');
  }
  let backends = [];
  let preferred = null;
  // The entity openGym's Coach last asked for (null: Home Assistant's preferred one): what the
  // page names, since the admin may have picked a particular entity in the Coach settings.
  let asked = null;

  function save() {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  /** The backend a request for `model` (null: Home Assistant's preferred one) goes to, or null. */
  function backendFor(model) {
    const id = model || preferred;
    return (id && backends.find(b => b.entity_id === id)) || null;
  }

  function recordOf(uid) {
    const r = typeof uid === 'string' && PROFILE_ID.test(uid) && Object.hasOwn(state.profiles, uid) ? state.profiles[uid] : null;
    return r && typeof r.backend_key === 'string' && typeof r.consented_at === 'string' ? r : null;
  }

  return {
    /** From each poll. */
    report(body) {
      backends = backendsFrom(body);
      const p = body?.preferred;
      preferred = typeof p === 'string' && backends.some(b => b.entity_id === p) ? p : null;
    },
    backendFor,
    /** From each Coach request: the model it named, null for the preferred entity. */
    noteModel(model) { asked = typeof model === 'string' && ENTITY_ID.test(model) ? model : null; },
    /** Whether `uid` has said yes to exactly the backend a request for `model` goes to. A null
     *  uid (a request whose profile cannot be told) never has. */
    allows(uid, model) {
      const backend = backendFor(model);
      const r = recordOf(uid);
      return !!(backend && r && r.backend_key === backendKey(backend));
    },
    /** What the page shows `uid` about the backend a Coach request would go to now. */
    view(uid) {
      const backend = backendFor(asked);
      const r = recordOf(uid);
      return {
        backend: backend ? { key: backendKey(backend), label: backend.label } : null,
        consented: !!(backend && r && r.backend_key === backendKey(backend)),
        record: r ? { consented_at: r.consented_at, backend_label: r.backend_label } : null,
      };
    },
    /** A yes for the backend the person was shown (`key`); false when that is no longer it. */
    agree(uid, key) {
      const backend = backendFor(asked);
      if (!PROFILE_ID.test(uid) || !backend || key !== backendKey(backend)) return false;
      state = { profiles: { ...state.profiles, [uid]: { consented_at: new Date(now()).toISOString(), backend_label: backend.label, backend_key: key } } };
      save();
      return true;
    },
    withdraw(uid) {
      if (!Object.hasOwn(state.profiles, uid)) return;
      const { [uid]: _gone, ...rest } = state.profiles;
      state = { profiles: rest };
      save();
    },
  };
}

// The page script's routes (web/ha-ai-consent.js), served by the gateway under ingress only, for
// the profile of the Home Assistant user ingress names: never one the browser names.
export const AI_CONSENT_PATH = '/og-ha/v1/coach-consent';

/** GET: what to show. POST {action: 'agree', backend_key} or {action: 'withdraw'}. */
export async function aiConsentRoute(req, res, uid, { store, enabled }) {
  const show = () => ({ enabled: !!enabled, ...store.view(uid) });
  if (req.method === 'GET') return sendJson(res, 200, show());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  // A form or a request from another site cannot send this: JSON only (a cross-origin JSON POST
  // needs a preflight nobody answers), and a browser that says where it came from must say here.
  const site = req.headers['sec-fetch-site'];
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || '')) || (site !== undefined && site !== 'same-origin')) {
    return sendJson(res, 403, { error: 'refused' });
  }
  let body;
  try { body = await readJsonBody(req); } catch (err) {
    if (!(err instanceof BadRequest)) throw err;
    return sendJson(res, 400, { error: err.message });
  }
  if (body?.action === 'withdraw') {
    store.withdraw(uid);
    return sendJson(res, 200, show());
  }
  if (body?.action === 'agree' && enabled) {
    if (!store.agree(uid, typeof body.backend_key === 'string' ? body.backend_key : '')) return sendJson(res, 409, { error: 'Home Assistant now uses another AI; read the new one first', ...show() });
    return sendJson(res, 200, show());
  }
  return sendJson(res, 400, { error: 'unknown action' });
}
