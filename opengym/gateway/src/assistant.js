// The `assistant_access` option (contract §6.2): a scoped openGym API token the add-on makes for
// itself, which discovery.js hands to Home Assistant's Model Context Protocol integration. This
// is the gateway's half: it owns the token. It is made with the chosen profile's own session on
// upstream's /api/tokens, kept (0600) in the state dir, and revoked when the option is off.
//
// Nothing here runs on a timer: every status() call first brings the token in line with the
// option and with openGym as it is now, and discovery calls it every 30 s.
import fs from 'node:fs';
import path from 'node:path';
import { ApiUnavailable, callApi } from './api.js';

// What the token is called under Settings -> API tokens. Tokens of this name in the chosen
// profile are the add-on's: a leftover one (state lost, crash mid-write) is revoked.
export const TOKEN_NAME = 'Home Assistant (add-on)';
export const SCOPES = { workouts: 'view', plans: 'apply', bodyweight: 'view' };
export const API_TOKEN = /^ogt_[A-Za-z0-9_-]{43}$/;
// The Supervisor's discovery ids (uuid4().hex). It goes into a URL, so nothing else is kept.
export const DISCOVERY_UUID = /^[0-9a-f]{32}$/;

const printable = s => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');

/**
 * The profile to act for, among the non-disabled ones: the one named by the option; with no
 * option, the only one, else the admin. -> { user } or { why }.
 */
export function pickProfile(users, wanted) {
  if (!users.length) return { why: 'there is no profile yet; open openGym once and it follows' };
  if (wanted) {
    const named = users.filter(u => String(u.name).trim().toLowerCase() === wanted.toLowerCase());
    if (named.length === 1) return { user: named[0] };
    return { why: `${named.length ? 'more than one profile is' : 'no profile is'} named ${JSON.stringify(printable(wanted))} (assistant_profile)` };
  }
  const user = users.length === 1 ? users[0] : users.find(u => u.admin === true);
  return user ? { user } : { why: 'there is no admin profile; set assistant_profile to a profile name' };
}

export function createAssistant({ enabled, profile = '', stateDir, internal, apiUrl, log = console }) {
  const file = path.join(stateDir, 'assistant.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* none yet, or unreadable: start over */ }
  let lastWhy = '';

  function save(next) {
    state = next;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }
  // What is left once the token is gone: only the discovery still to withdraw.
  const forget = () => save(state.uuid ? { uuid: state.uuid } : {});

  async function api(session, method, pathname, body) {
    const res = await callApi(apiUrl, method, pathname, { token: session, body });
    if (res.status !== 200 || !res.json) {
      // Status only: an answer's body can hold the new token.
      log.warn(`openGym gateway: assistant access: ${method} ${pathname} answered ${res.status}`);
      throw new ApiUnavailable();
    }
    return res.json;
  }

  // Revoke the token on record. False when it could not be done yet (its profile is disabled, so
  // there is no session to do it with, and the token would work again once re-enabled).
  async function revoke(users) {
    if (!state.id) return true;
    if (!users.some(u => u.id === state.uid)) return true; // the profile is gone, its tokens with it
    const session = await internal.session(state.uid);
    if (!session) return false;
    await api(session, 'POST', '/api/tokens/revoke', { id: state.id });
    log.log('openGym gateway: assistant access: the token was revoked');
    return true;
  }

  async function reconcile() {
    if (!enabled && !state.id) return;
    const users = await internal.users();
    if (!enabled) {
      if (await revoke(users)) forget();
      return;
    }
    const active = users.filter(u => !u.disabled);
    // The profile chosen earlier stays while it exists and the option is unchanged.
    let target = state.want === profile ? active.find(u => u.id === state.uid) : null;
    let why = '';
    if (!target) ({ user: target, why = '' } = pickProfile(active, profile));
    if (state.id && target?.id !== state.uid) {
      await revoke(users);
      forget();
    }
    if (!target) {
      if (why !== lastWhy) log.log(`openGym gateway: assistant access is waiting: ${why}`);
      lastWhy = why;
      return;
    }
    lastWhy = '';
    const session = await internal.session(target.id);
    if (!session) return; // disabled or deleted this very moment; the next call sees it
    // The list, not a use of the token: it leaves "last used" in openGym meaning what it says.
    const { tokens } = await api(session, 'GET', '/api/tokens');
    if (state.token && state.uid === target.id && tokens.some(t => t.id === state.id)) {
      if (state.want !== profile) save({ ...state, want: profile });
      return;
    }
    // None yet, or revoked in openGym, or ended by "sign out everywhere" or a new password.
    for (const t of tokens.filter(t => t.name === TOKEN_NAME)) {
      await api(session, 'POST', '/api/tokens/revoke', { id: t.id });
    }
    const made = await api(session, 'POST', '/api/tokens', { name: TOKEN_NAME, scopes: SCOPES, days: 0 });
    if (!API_TOKEN.test(made.token) || typeof made.id !== 'string') throw new ApiUnavailable();
    save({ ...(state.uuid ? { uuid: state.uuid } : {}), uid: target.id, want: profile, id: made.id, token: made.token });
    log.log(`openGym gateway: assistant access uses the profile ${printable(target.name)}`);
  }

  // One at a time: two reconciliations would make two tokens.
  let queue = Promise.resolve();
  const serial = fn => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };

  return {
    /** -> { enabled, token, uuid, pending }. Throws when openGym cannot be asked. */
    status: () => serial(async () => {
      try { await reconcile(); } catch (err) {
        // Off: the announcement is withdrawn whether or not the token could be revoked yet.
        if (enabled) throw err;
      }
      return { enabled, token: (enabled && state.token) || null, uuid: state.uuid || null, pending: !enabled && !!state.id };
    }),
    /** Discovery reports the id of its announcement, or null once withdrawn. */
    announced: uuid => serial(async () => {
      const { uuid: _old, ...rest } = state;
      save(uuid ? { ...rest, uuid } : rest);
    }),
  };
}
