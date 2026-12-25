// GET /ha/v1/training?since=<cursor> (contract §7): who is training now, as a long poll, so Home
// Assistant's "Workout in progress" follows within seconds instead of the summary's minute.
//
// The state is the same as the summary's `training` (patch GET /internal/users `live`, upstream's
// in-memory presence). The cursor is a hash of that state, so a gateway restart needs nothing
// stored: a caller with a cursor this gateway does not match simply gets the state at once.
// While at least one request is held, one shared timer reads /internal/users every `checkMs`;
// with nobody waiting there is no timer at all.
import crypto from 'node:crypto';
import { NOT_RESPONDING } from './proxy.js';
import { sendJson } from './json.js';
import { trainingOf } from './summary.js';

/** {cursor, profiles: {id: {active, started_at}}} for the enabled profiles in `users`. */
export function trainingState(users) {
  const profiles = {};
  for (const u of users) if (!u.disabled) profiles[u.id] = trainingOf(u);
  const list = Object.keys(profiles).sort().map(id => [id, profiles[id].active, profiles[id].started_at]);
  const cursor = crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 16);
  return { cursor, profiles };
}

/** `internal`: createInternalClient(). `holdMs` / `checkMs` / `maxWaiters` are injectable for tests. */
export function createTrainingWatch({ internal, holdMs = 25_000, checkMs = 2_000, maxWaiters = 4 }) {
  const waiters = new Set(); // { since, answer(status, body) }
  let timer = null;
  let checking = false;
  let reading = null;

  // One read at a time, shared by whoever asks while it is in flight.
  const read = () => (reading ||= internal.users().then(trainingState).finally(() => { reading = null; }));

  function schedule() {
    if (timer || checking || !waiters.size) return;
    timer = setTimeout(check, checkMs);
  }

  async function check() {
    timer = null;
    checking = true;
    let state = null;
    try { state = await read(); } catch { /* answered below as 502, whatever it was */ }
    checking = false;
    for (const w of [...waiters]) {
      if (!state) w.answer(502, NOT_RESPONDING);
      else if (state.cursor !== w.since) w.answer(200, state);
      else w.latest = state;
    }
    schedule();
  }

  async function route(req, res) {
    const since = new URL(req.url || '/', 'http://gateway').searchParams.get('since');
    const state = await read(); // InternalUnavailable: the caller's 502
    if (!since || since !== state.cursor || waiters.size >= maxWaiters) return sendJson(res, 200, state);
    const [status, body] = await new Promise(resolve => {
      const w = {
        since,
        latest: state,
        answer: (s, b) => {
          if (!waiters.has(w)) return;
          clearTimeout(hold);
          waiters.delete(w);
          if (!waiters.size && timer) { clearTimeout(timer); timer = null; }
          resolve([s, b]);
        },
      };
      // Nothing changed: the newest state read, which still carries the caller's cursor.
      const hold = setTimeout(() => w.answer(200, w.latest), holdMs);
      res.on('close', () => w.answer(0, null)); // gone
      waiters.add(w);
      schedule();
    });
    if (status && !res.destroyed && !res.writableEnded) sendJson(res, status, body);
  }

  return { route, waiting: () => waiters.size, ticking: () => timer !== null };
}
