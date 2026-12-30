// The gateway: first hop for every request on port 8099 (contract §6, §7).
//
//   /healthz            -> the api's own health check, for every peer
//   /ha/v1/*            -> the integration API (Bearer integration token), for every peer
//   /mcp                -> the MCP-over-HTTPS server (token per request), for every peer
//   ingress peer        -> session for the HA user, then nginx, with framing allowed for HA
//   /ha/v1/assistant    -> the add-on's own discovery, from loopback only (§6.2)
//   /ha/v1/llm/*        -> the integration fetching and answering Coach requests (§6.3)
//   /ha/v1/training     -> who is training now, as a long poll (§7)
//   /ha/llm/*           -> openGym's Coach, from loopback with its own key only (§6.3)
//   /ha/coach-memory*   -> the Coach's memory and persona of the caller's own profile (§6.6)
//   /og-ha/v1/coach-consent -> the Coach consent banner, for the caller's own profile (§6.3)
//   any other peer      -> nginx untouched when direct access is on, else 403
import http from 'node:http';
import { callApi, ApiUnavailable } from './api.js';
import { AI_CONSENT_PATH, aiConsentRoute } from './ai-consent.js';
import { DISCOVERY_UUID } from './assistant.js';
import { logBodyWeight, UNKNOWN_PROFILE } from './bodyweight.js';
import { LLM_PATH } from './llm.js';
import { COACH_MEMORY_PATH, createCoachMemory, sessionProfile } from './coach-memory.js';
import { describeGyms, GYMS_UNAVAILABLE, setGym } from './gyms.js';
import { InternalUnavailable } from './internal.js';
import { addSessionCookie, ingressMethod, LENGTH_HEADER, METHOD_HEADER, rewriteIngressResponse, tunnelledLength, shouldDropOrigin, stripSessionCookies, utf8FromHeader } from './ingress.js';
import { BadRequest, readJsonBody, sendJson } from './json.js';
import { NOT_RESPONDING, proxyRequest, withoutHopByHop } from './proxy.js';
import { buildSummary, createStateReader } from './summary.js';
import { CALENDAR_UNAVAILABLE, calendarEvents, feedSharesWorkouts, parseRange } from './calendar.js';
import { createTrainingWatch } from './training.js';
import { bearerMatches } from './token.js';

// The Supervisor's ingress proxy. Exactly this address, not the hassio /23: the network's
// gateway (.1) is inside that range and is what host-published ports arrive from, so a range
// check would trust forged identity headers from the LAN. Deliberately not configurable.
export const INGRESS_PEER = '172.30.32.2';

/** The TCP peer of the request, IPv4-mapped IPv6 shown as plain IPv4. */
export function socketPeer(req) {
  const addr = req.socket.remoteAddress || '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

export const DIRECT_OFF = { error: "Direct access is turned off. Open openGym from the Home Assistant sidebar, or set the add-on's external_url option." };
// The MCP endpoint (docs/MCP_REMOTE.md). nginx proxies it to the loopback MCP server, which
// authenticates every request with its own scoped token (Settings -> API tokens). It is therefore
// NOT part of the ingress-only surface: Home Assistant's own containers and the local network
// reach it on 8099 while direct access stays off, which is exactly how upstream serves it. The
// app's own routes (/api, the UI) are unaffected and keep the direct-access rule.
export const MCP_PATH = '/mcp';
const UNAUTHORIZED = { error: 'unauthorized' };
const NOT_FOUND = { error: 'not found' };

// Log lines carry names HA users chose themselves: no control characters (C0, DEL, C1 — a
// UTF-8 name can decode to U+0085 NEL) and no Unicode line separators, so no forged lines.
const printable = s => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');

/**
 * Headers for any proxied request: hop-by-hop removed, every X-Remote-User-* removed (only the
 * gateway decides who a request is), and the client address set from the socket — never taken
 * from what the client claims.
 */
export function forwardHeaders(req, peer) {
  const headers = withoutHopByHop(req.headers);
  for (const name of Object.keys(headers)) if (name.startsWith('x-remote-user-')) delete headers[name];
  delete headers[METHOD_HEADER];
  delete headers[LENGTH_HEADER];
  headers['x-forwarded-for'] = peer;
  headers['x-real-ip'] = peer;
  delete headers['cf-connecting-ip'];
  return headers;
}

/**
 * The request handler. `config`: { directAccess, webUrl, apiUrl, integrationToken, version,
 * opengymVersion, dataDir, envTz, coachMemoryDir }. `internal`: createInternalClient(). `assistant`: createAssistant(). `effectiveRoutineId`:
 * upstream queue.js. `calendarLib`: async () => calendar.js loadCalendarLib(), or null. `gymLib`: async () => gyms.js loadGymLib(), or null when it cannot be
 * loaded. `libraryName`: upstream coach/core/library.js libraryName (exercise names in the
 * summary's records), or null. `peerOf` is injectable for tests only; production uses the socket.
 */
export function createGateway({ config, internal, effectiveRoutineId, libraryName = null, gymLib = async () => null, calendarLib = async () => null, assistant = null, llm = null, aiConsent = null, training = null, peerOf = socketPeer, log = console, now = () => Date.now() }) {
  const web = new URL(config.webUrl);
  const reader = createStateReader(config.dataDir);
  const trainingWatch = training || createTrainingWatch({ internal });
  const coachMemory = createCoachMemory({ dir: config.coachMemoryDir, internal, apiUrl: config.apiUrl, log, now });

  // The id in an /ha/v1/profiles/{id}/... path, or null when it does not decode.
  const decodeId = raw => { try { return decodeURIComponent(raw); } catch { return null; } };

  async function readBody(req, res) {
    try { return { body: await readJsonBody(req) }; } catch (err) {
      if (!(err instanceof BadRequest)) throw err;
      sendJson(res, 400, { error: err.message });
      return null;
    }
  }

  async function gymRoute(req, res, profileId, route) {
    if (profileId === null) return sendJson(res, 404, UNKNOWN_PROFILE);
    const lib = await gymLib();
    if (!lib) return sendJson(res, 502, GYMS_UNAVAILABLE);
    if (route === 'gym') {
      const read = await readBody(req, res);
      if (!read) return;
      const out = await setGym({ profileId, body: read.body, internal, apiUrl: config.apiUrl, lib, now });
      return sendJson(res, out.status, out.body);
    }
    // Read from disk, like the summary: GET /api/data would record a sync for this profile.
    const users = await internal.users();
    if (!users.some(u => u.id === profileId && !u.disabled)) return sendJson(res, 404, UNKNOWN_PROFILE);
    const state = await reader.read(profileId); // null: none yet; a symbol: unreadable
    if (typeof state === 'symbol') return sendJson(res, 502, NOT_RESPONDING);
    return sendJson(res, 200, { profile_id: profileId, ...describeGyms(state, lib) });
  }

  // GET /ha/v1/calendar?profile=&start=&end= (contract §7), read from disk like the summary.
  async function calendarRoute(req, res) {
    const params = new URL(req.url || '/', 'http://gateway').searchParams;
    const range = parseRange(params);
    if (range.error) return sendJson(res, 400, { error: range.error });
    const profileId = params.get('profile');
    const users = await internal.users();
    if (!profileId || !users.some(u => u.id === profileId && !u.disabled)) return sendJson(res, 404, UNKNOWN_PROFILE);
    const lib = await calendarLib();
    if (!lib) return sendJson(res, 502, CALENDAR_UNAVAILABLE);
    const state = await reader.read(profileId); // null: none yet; a symbol: unreadable
    if (typeof state === 'symbol') return sendJson(res, 502, NOT_RESPONDING);
    // Finished workouts only when the person's own openGym calendar feed shares them.
    const done = state ? await feedSharesWorkouts({ internal, apiUrl: config.apiUrl, uid: profileId }) : false;
    return sendJson(res, 200, { profile_id: profileId, ...calendarEvents(state, { ...range, now: now(), envTz: config.envTz, lib, done }) });
  }

  async function health(req, res) {
    try {
      const { status, json } = await callApi(config.apiUrl, 'GET', '/api/health', { timeoutMs: 5_000 });
      // Our own api's health answer ({ok, users, writable}); re-serialised, so only JSON passes.
      if (json && typeof json === 'object') return sendJson(res, status, json);
      return sendJson(res, 502, NOT_RESPONDING);
    } catch (err) {
      if (err instanceof ApiUnavailable) return sendJson(res, 502, NOT_RESPONDING);
      throw err;
    }
  }

  async function integration(req, res, pathname) {
    if (pathname === '/ha/v1/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, version: config.version, opengym_version: config.opengymVersion });
    }
    if (!bearerMatches(req.headers.authorization, config.integrationToken)) return sendJson(res, 401, UNAUTHORIZED);
    try {
      // The assistant token is for the add-on's own discovery (in this container), not for the
      // integration, which holds the same Bearer: any other peer finds nothing here.
      if (pathname === '/ha/v1/assistant') {
        if (!assistant || peerOf(req) !== '127.0.0.1') return sendJson(res, 404, NOT_FOUND);
        if (req.method === 'GET') return sendJson(res, 200, await assistant.status());
        if (req.method !== 'POST') return sendJson(res, 404, NOT_FOUND);
        const read = await readBody(req, res);
        if (!read) return;
        const uuid = read.body?.uuid ?? null;
        if (uuid !== null && !DISCOVERY_UUID.test(uuid)) return sendJson(res, 400, { error: 'invalid uuid' });
        await assistant.announced(uuid);
        return sendJson(res, 200, {});
      }
      if (llm && pathname === '/ha/v1/llm/poll' && req.method === 'POST') {
        const read = await readBody(req, res);
        if (!read) return;
        return await llm.poll(req, res, read.body);
      }
      if (llm && pathname === '/ha/v1/llm/result' && req.method === 'POST') return await llm.result(req, res);
      if (pathname === '/ha/v1/profiles' && req.method === 'GET') {
        const users = await internal.users();
        return sendJson(res, 200, { profiles: users.filter(u => !u.disabled).map(u => ({ id: u.id, name: u.name, admin: u.admin === true, ha_user_id: typeof u.ha === 'string' && u.ha ? u.ha : null })) });
      }
      if (pathname === '/ha/v1/summary' && req.method === 'GET') {
        const users = await internal.users();
        return sendJson(res, 200, await buildSummary(users, { reader, now: now(), envTz: config.envTz, effectiveRoutineId, libraryName }));
      }
      if (pathname === '/ha/v1/calendar' && req.method === 'GET') return await calendarRoute(req, res);
      if (pathname === '/ha/v1/training' && req.method === 'GET') return await trainingWatch.route(req, res);
      const g = /^\/ha\/v1\/profiles\/([^/]+)\/(gyms|gym)$/.exec(pathname);
      if (g && req.method === (g[2] === 'gym' ? 'POST' : 'GET')) return await gymRoute(req, res, decodeId(g[1]), g[2]);
      const m = /^\/ha\/v1\/profiles\/([^/]+)\/bodyweight$/.exec(pathname);
      if (m && req.method === 'POST') {
        const profileId = decodeId(m[1]);
        if (profileId === null) return sendJson(res, 404, UNKNOWN_PROFILE);
        const read = await readBody(req, res);
        if (!read) return;
        const out = await logBodyWeight({ profileId, body: read.body, internal, apiUrl: config.apiUrl, now, envTz: config.envTz });
        return sendJson(res, out.status, out.body);
      }
      return sendJson(res, 404, NOT_FOUND);
    } catch (err) {
      if (err instanceof InternalUnavailable || err instanceof ApiUnavailable) return sendJson(res, 502, NOT_RESPONDING);
      throw err;
    }
  }

  // The Coach consent banner's routes (ai-consent.js), for the caller's own profile: the HA user
  // ingress names, or with direct access the openGym session's own cookie (as coach-memory.js).
  async function consentRoute(req, res, peer) {
    let uid;
    try {
      if (peer === INGRESS_PEER) {
        const haUser = req.headers['x-remote-user-id'];
        if (!haUser) return sendJson(res, 401, UNAUTHORIZED);
        const session = await internal.haSession(haUser, utf8FromHeader(req.headers['x-remote-user-display-name'] || req.headers['x-remote-user-name'] || ''));
        if (!session.token || session.user?.disabled === true || typeof session.user?.id !== 'string') return sendJson(res, 403, { error: 'this profile is disabled' });
        uid = session.user.id;
      } else {
        if (!config.directAccess) return sendJson(res, 403, DIRECT_OFF);
        uid = await sessionProfile(config.apiUrl, req.headers.cookie);
        if (!uid) return sendJson(res, 401, UNAUTHORIZED);
      }
    } catch (err) {
      if (err instanceof InternalUnavailable) return sendJson(res, 502, NOT_RESPONDING);
      throw err;
    }
    return await aiConsentRoute(req, res, uid, aiConsent);
  }

  async function ingress(req, res, pathname, peer) {
    const headers = forwardHeaders(req, peer);
    // 1. The minted session must be the only credential: drop the client's own session cookies
    //    (a direct-port sign-in on the same host name rides along, cookies ignore ports) and any
    //    Authorization, with or without an identity on this request.
    const cookie = stripSessionCookies(headers.cookie);
    if (cookie === undefined) delete headers.cookie; else headers.cookie = cookie;
    delete headers.authorization;

    // 2. The HA user's session, for api calls only — static files need none.
    const haUserId = req.headers['x-remote-user-id'];
    if (haUserId && pathname.startsWith('/api/')) {
      const name = utf8FromHeader(req.headers['x-remote-user-display-name'] || req.headers['x-remote-user-name'] || '');
      let session;
      try { session = await internal.haSession(haUserId, name); } catch (err) {
        // Not anonymous: a 401 would make the app drop the signed-in user; a 502 keeps its copy
        // and retries, which is what "the backend is briefly down" should look like.
        if (err instanceof InternalUnavailable) return sendJson(res, 502, NOT_RESPONDING);
        throw err;
      }
      if (session.created && session.user.admin === true) {
        log.log(`openGym: HA user ${printable(session.user.name)} is the openGym admin (first profile on this instance)`);
      }
      // A disabled profile gets no token and goes on anonymously: upstream's own sign-in screen.
      if (session.token) headers.cookie = addSessionCookie(headers.cookie, session.token);
    }

    // 3. Never a Bearer (upstream skips CSRF for Bearer callers). Origin only for the narrow
    //    no-Sec-Fetch-Site case, see shouldDropOrigin.
    if (shouldDropOrigin(req.method, headers)) delete headers.origin;

    // 4. Response rewrites for HA's frame.
    const ingressPath = req.headers['x-ingress-path'];
    // 5. A media upload the page sent as POST goes on as its PUT, with its real length (see
    //    ingressMethod, tunnelledLength).
    const method = ingressMethod(req.method, pathname, req.headers);
    const bodyLength = method === req.method ? undefined : tunnelledLength(method, req.headers);
    proxyRequest(req, res, { target: web, method, headers, bodyLength, rewriteResponseHeaders: h => rewriteIngressResponse(h, ingressPath), log });
  }

  return async function handle(req, res) {
    try {
      const pathname = (req.url || '/').split('?')[0];
      if (pathname === '/healthz') return await health(req, res);
      if (pathname === '/ha/v1' || pathname.startsWith('/ha/v1/')) return await integration(req, res, pathname);
      const peer = peerOf(req);
      // Never passed on to openGym, whoever asks.
      if (pathname === LLM_PATH || pathname.startsWith(`${LLM_PATH}/`)) {
        return llm ? await llm.openai(req, res, pathname, peer) : sendJson(res, 404, NOT_FOUND);
      }
      // Never passed on either: the caller's own profile, from ingress or (direct access) its session.
      if (pathname === COACH_MEMORY_PATH || pathname.startsWith(`${COACH_MEMORY_PATH}/`)) {
        if (peer === INGRESS_PEER) return await coachMemory(req, res, pathname, 'ingress');
        if (!config.directAccess) return sendJson(res, 403, DIRECT_OFF);
        return await coachMemory(req, res, pathname, 'direct');
      }
      if (aiConsent && pathname === AI_CONSENT_PATH) return await consentRoute(req, res, peer);
      if (peer === INGRESS_PEER) return await ingress(req, res, pathname, peer);
      // Not ingress. /mcp authenticates each request with its own scoped token, so it is served
      // to any peer; everything else needs direct access turned on.
      if (pathname === MCP_PATH) return proxyRequest(req, res, { target: web, headers: forwardHeaders(req, peer), log });
      if (!config.directAccess) return sendJson(res, 403, DIRECT_OFF);
      return proxyRequest(req, res, { target: web, headers: forwardHeaders(req, peer), log });
    } catch (err) {
      // A bug, not an expected failure: the stack goes to the add-on log, the client gets a
      // fixed message.
      log.error('openGym gateway: unexpected error', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.destroy();
    }
  };
}

/** The HTTP server with the contract's timeouts. */
export function createHttpServer(handler) {
  const server = http.createServer(handler);
  server.requestTimeout = 30 * 60 * 1000; // a 48 MB workout video over a slow phone link
  server.headersTimeout = 60 * 1000;
  // Longer than aiohttp's 15 s keep-alive reuse window: the Supervisor must never pick a pooled
  // connection this server is closing at that very moment (a stale-socket 502 in the panel).
  server.keepAliveTimeout = 65 * 1000;
  return server;
}
