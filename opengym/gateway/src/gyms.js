// GET /ha/v1/profiles/{id}/gyms and POST /ha/v1/profiles/{id}/gym (contract §7).
//
// A "gym" is one of openGym's equipment profiles (S.equipProfiles). Since openGym 1.4.4 each one
// also keeps its own plates, dumbbells, bars and machine stacks, and the top-level fields hold a
// working copy of one gym's (the one `invGym` names). Switching is therefore not a matter of
// setting `activeEquipId`: the gateway runs the app's own switchGym, syncGymInventory and
// stampChange, imported from the upstream source the image ships for its MCP server, in the order
// the app's store runs them (useStore update), and writes the result through upstream's sync route.
// Nothing of those rules is copied here.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApiUnavailable, callApi } from './api.js';
import { CONFLICT, NOT_RESPONDING, UNKNOWN_PROFILE } from './bodyweight.js';
import { InternalUnavailable } from './internal.js';
import { profileUnit } from './units.js';

const ATTEMPTS = 3;
const GYM_MAX = 200;

export const NO_GYMS = { error: 'This profile has no gyms yet. Add an equipment profile in openGym under Settings, Equipment.' };
export const GYMS_UNAVAILABLE = { error: 'gym support does not work with this openGym release; check the add-on log' };

const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v);
const list = v => (Array.isArray(v) ? v : []);
const map = v => (isMap(v) ? v : {});
const strings = v => list(v).filter(x => typeof x === 'string' && x);
const positive = v => list(v).map(Number).filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);

/**
 * Upstream's gym functions from `dir` (its frontend/src/lib). Releases move files between .ts
 * and .js, so either is taken. Throws when a file or a function is missing.
 */
export async function loadGymLib(dir) {
  async function load(name, wanted) {
    const file = [`${name}.ts`, `${name}.js`].map(f => path.join(dir, f)).find(f => fs.existsSync(f));
    if (!file) throw new Error(`${dir} has no ${name}.ts or ${name}.js`);
    const mod = await import(pathToFileURL(file).href);
    for (const fn of wanted) if (typeof mod[fn] !== 'function') throw new Error(`${file} has no ${fn} export`);
    return mod;
  }
  const inventory = await load('gym-inventory', ['switchGym', 'syncGymInventory', 'gymsOf', 'gymLabel']);
  const merge = await load('sync-merge', ['stampChange', 'highestStamp']);
  const equipment = await load('equipment', ['profileEquipment']);
  const machines = await load('machine-kinds', ['profileMachines']);
  const catalogue = await load('exercises-data', []);
  const names = new Map(list(catalogue.EXDB).map(e => [e.id, e.n]));
  return {
    switchGym: inventory.switchGym,
    syncGymInventory: inventory.syncGymInventory,
    gymsOf: inventory.gymsOf,
    gymLabel: inventory.gymLabel,
    stampChange: merge.stampChange,
    highestStamp: merge.highestStamp,
    profileEquipment: equipment.profileEquipment,
    profileMachines: machines.profileMachines,
    exerciseName: (S, id) => list(S.customEx).find(e => e?.id === id)?.n || names.get(id) || null,
  };
}

/** One gym's inventory field: the working copy for the gym it belongs to, else the gym's own. */
function inventory(S, gym, key) {
  const owner = S.invGym ?? S.activeEquipId;
  // A gym with no list of its own yet starts with the one in use (upstream syncGymInventory).
  return map(gym.id !== owner && key in gym ? gym[key] : S[key]);
}

function describeGym(S, gym, unit, lib) {
  const plates = Object.entries(map(inventory(S, gym, 'plates')[unit]))
    .map(([size, pairs]) => ({ weight: Number(size), pairs: Number(pairs) }))
    .filter(p => Number.isFinite(p.weight) && p.weight > 0);
  const dumbbells = inventory(S, gym, 'dumbbells');
  const bells = positive(dumbbells[unit]?.weights);
  const stacks = Object.entries(inventory(S, gym, 'stackWeights'))
    .map(([id, v]) => ({ exercise_id: id, exercise: lib.exerciseName(S, id), unit: v?.unit === 'lb' ? 'lb' : v?.unit === 'kg' ? 'kg' : unit, weights: positive(v?.weights) }))
    .filter(s => s.weights.length);
  return {
    id: gym.id,
    name: lib.gymLabel(gym),
    active: gym.id === S.activeEquipId,
    equipment: strings(lib.profileEquipment(gym)),
    machines: strings(lib.profileMachines(gym)),
    kit: strings(gym.kit),
    // No list = openGym's standard set (plates), any weight (dumbbells): null, not "none".
    plates: plates.length ? plates.filter(p => p.pairs > 0).sort((a, b) => b.weight - a.weight) : null,
    dumbbells: bells.length ? bells : null,
    no_dumbbells: dumbbells.none?.on === true,
    // Only the bars the person set a weight for; any other bar type has openGym's built-in weight.
    bars: Object.fromEntries(Object.entries(map(inventory(S, gym, 'barDefaults')[unit])).filter(([, w]) => Number.isFinite(w))),
    stack_weights: stacks,
  };
}

/** What a profile document says about its gyms. `S` may be null (never synced). */
export function describeGyms(S, lib) {
  const unit = profileUnit(S);
  const gyms = S ? lib.gymsOf(S) : [];
  return {
    unit,
    active_gym_id: gyms.find(g => g.id === S.activeEquipId)?.id ?? null,
    // openGym (the Coach included) limits exercises to the active gym's equipment only when on.
    equip_filter_on: S?.equipFilterOn === true,
    gyms: gyms.map(g => describeGym(S, g, unit, lib)),
  };
}

/** The gym `wanted` names: an exact id, else a name (any case). -> { gym } or { status, body }. */
export function findGym(S, wanted, lib) {
  const gyms = lib.gymsOf(S);
  if (!gyms.length) return { status: 404, body: NO_GYMS };
  const byId = gyms.find(g => g.id === wanted);
  if (byId) return { gym: byId };
  const name = wanted.toLowerCase();
  const matches = gyms.filter(g => lib.gymLabel(g).toLowerCase() === name);
  if (matches.length === 1) return { gym: matches[0] };
  const names = gyms.map(g => lib.gymLabel(g));
  if (matches.length) return { status: 409, body: { error: `more than one gym has that name; use its id: ${matches.map(g => g.id).join(', ')}`, gyms: names } };
  return { status: 404, body: { error: `unknown gym; the gyms are: ${names.join(', ')}`, gyms: names } };
}

/**
 * `S` with gym `id` made active the way the app's store does it on a change (useStore update).
 * `S` itself is left as it was.
 */
export function applySwitch(S, id, lib, wall) {
  const next = structuredClone(S);
  const now = Math.max(wall, lib.highestStamp(S) + 1);
  lib.switchGym(next, id, now);
  lib.syncGymInventory(next, S, now);
  next._ts = lib.stampChange(S, next, now);
  return next;
}

/** POST /ha/v1/profiles/{id}/gym. -> { status, body } with curated bodies only. */
export async function setGym({ profileId, body, internal, apiUrl, lib, now = () => Date.now() }) {
  const wanted = isMap(body) && typeof body.gym === 'string' ? body.gym.trim() : '';
  if (!wanted || wanted.length > GYM_MAX) return { status: 400, body: { error: 'gym must be the id or name of a gym' } };

  try {
    const token = await internal.session(profileId);
    if (!token) return { status: 404, body: UNKNOWN_PROFILE };

    const got = await callApi(apiUrl, 'GET', '/api/data', { token });
    if (got.status === 401) return { status: 404, body: UNKNOWN_PROFILE };
    if (got.status !== 200 || !got.json) return { status: 502, body: NOT_RESPONDING };
    let state = got.json.state;
    let rev = got.json.rev;

    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      if (!state || typeof state !== 'object') return { status: 404, body: NO_GYMS };
      const found = findGym(state, wanted, lib);
      if (!found.gym) return found;
      const done = (next, changed, savedRev) => ({
        status: 200,
        body: {
          profile_id: profileId, changed,
          active_gym: { id: found.gym.id, name: lib.gymLabel(found.gym) },
          equip_filter_on: next.equipFilterOn === true,
          rev: typeof savedRev === 'number' ? savedRev : null,
        },
      });
      // As the app's gym menu: picking the active gym changes nothing.
      if (state.activeEquipId === found.gym.id) return done(state, false, rev);

      const next = applySwitch(state, found.gym.id, lib, now());
      // `stamped`, as the app sends it: the change carries its own edit times, so upstream does
      // not restamp it (and does not put back the old gym's bars when the new one has none).
      const put = { state: next, stamped: true, baseRev: typeof rev === 'number' ? rev : 0 };
      if (typeof state._wid === 'string') put.baseWid = state._wid;
      const res = await callApi(apiUrl, 'PUT', '/api/data', { token, body: put });
      if (res.status === 200 && res.json) return done(next, true, res.json.rev);
      if (res.status === 401) return { status: 404, body: UNKNOWN_PROFILE };
      if (res.status !== 409 || !res.json) return { status: 502, body: NOT_RESPONDING };
      state = res.json.state;
      rev = res.json.rev;
    }
    return { status: 409, body: CONFLICT };
  } catch (err) {
    if (err instanceof InternalUnavailable || err instanceof ApiUnavailable) return { status: 502, body: NOT_RESPONDING };
    throw err;
  }
}
