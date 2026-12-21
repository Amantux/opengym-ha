// The `coach_uses_home_assistant` option (contract §6.3): points openGym's AI Coach at llm.js,
// with an admin profile's own session on upstream's /api/admin/coach routes, and puts back what
// was there when the option is switched off.
//
// It is set up once, when the option is switched on. A provider the admin picks afterwards stays.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ApiUnavailable, callApi } from './api.js';
import { DEFAULT_MODEL } from './llm.js';

const OURS = 'compatible';

export function createCoach({ enabled, stateDir, internal, apiUrl, baseUrl, log = console }) {
  const file = path.join(stateDir, 'coach.json');
  let state = {}; // { key, stage: 'applying'|'applied'|'refused', prev: { provider, enabled, baseUrl, model } }
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* none yet, or unreadable: start over */ }
  // "Refused" is for this run only: restarting the add-on tries again.
  if (state.stage === 'refused') state = {};
  let lastWhy = '';
  const say = why => { if (why !== lastWhy) log.log(`openGym gateway: Coach: ${why}`); lastWhy = why; };

  function save(next) {
    state = next;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  async function api(session, method, pathname, body) {
    // GET /api/admin/coach asks the provider for its models first, hence the longer wait.
    const res = await callApi(apiUrl, method, pathname, { token: session, body, timeoutMs: 40_000 });
    if (res.status !== 200 || !res.json) {
      log.warn(`openGym gateway: Coach: ${method} ${pathname} answered ${res.status}`);
      throw new ApiUnavailable();
    }
    return res.json;
  }

  async function reconcile() {
    if (enabled ? state.stage === 'applied' || state.stage === 'refused' : !state.stage) return;
    const admin = (await internal.users()).find(u => u.admin === true && !u.disabled);
    const session = admin && await internal.session(admin.id);
    if (!session) return say('waiting: there is no admin profile yet; open openGym once and it follows');
    const read = () => api(session, 'GET', '/api/admin/coach');
    const configure = patch => api(session, 'POST', '/api/admin/coach/config', patch);
    let now = await read();
    if (now.disabledByEnv) return say('it is switched off by COACH_DISABLED');

    if (!enabled) {
      // Only what is still ours is undone: an admin who moved on keeps their choice.
      if (now.provider === OURS && now.baseUrl === baseUrl) {
        const prev = state.prev || { provider: 'fixture', enabled: false };
        await api(session, 'POST', '/api/admin/coach/disconnect', { provider: OURS });
        await configure({ model: prev.model || '', ...(prev.baseUrl ? { baseUrl: prev.baseUrl } : {}) });
        // With no address to go back to, the endpoint provider cannot stay switched on.
        await configure({ provider: prev.provider, enabled: prev.provider === OURS && !prev.baseUrl ? false : prev.enabled });
        log.log('openGym gateway: Coach: the Home Assistant connection was removed and the earlier settings restored');
      }
      save({});
      return;
    }

    const before = state.stage === 'applying' && state.prev ? state.prev : { provider: now.provider, enabled: now.enabled };
    if (now.provider !== OURS) {
      await configure({ provider: OURS });
      now = await read();
    }
    const theirs = now.baseUrl && now.baseUrl !== baseUrl ? now.baseUrl : null;
    // Changing the address makes openGym delete the key stored for the old one, for good.
    if (theirs && now.providers.find(p => p.id === OURS)?.connected) {
      await configure({ provider: before.provider });
      state = { stage: 'refused' };
      return say('not changed: its OpenAI-compatible endpoint already holds your own address and key. Disconnect that key in openGym\'s Coach settings and restart the add-on to use Home Assistant');
    }
    const prev = theirs ? { ...before, baseUrl: theirs, model: now.model || '' } : before;
    const key = state.key || crypto.randomBytes(32).toString('base64url');
    save({ stage: 'applying', key, prev });
    await configure({ baseUrl, model: DEFAULT_MODEL, enabled: true });
    await api(session, 'POST', '/api/admin/coach/connect', { provider: OURS, type: 'apikey', token: key, account: 'Home Assistant' });
    save({ stage: 'applied', key, prev });
    lastWhy = '';
    log.log('openGym gateway: Coach: now uses Home Assistant\'s AI Task entities');
  }

  let running = null;
  return {
    /** The secret openGym's Coach presents to llm.js; null when the option is off. */
    key: () => (enabled && state.key) || null,
    /** One at a time; never throws (the next call tries again). */
    reconcile: () => (running ||= reconcile()
      .catch(err => say(`not set up yet: ${err instanceof ApiUnavailable ? err.message : 'openGym could not be asked'}`))
      .finally(() => { running = null; })),
  };
}
