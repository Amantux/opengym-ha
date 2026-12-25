// Entry point: node /opt/gateway/src/server.js (run as `app` by the entrypoint).
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGateway, createHttpServer } from './gateway.js';
import { createAiConsent } from './ai-consent.js';
import { createAssistant } from './assistant.js';
import { createCoach } from './coach.js';
import { loadCalendarLib } from './calendar.js';
import { createLlmBridge, LLM_PATH } from './llm.js';
import { loadGymLib } from './gyms.js';
import { createInternalClient } from './internal.js';
import { sweepDeleted } from './coach-memory.js';
import { readAssistantOptions, readCoachOption, resolveOptionsFile } from './options.js';
import { ensureIntegrationToken } from './token.js';

const env = process.env;

const optionsFile = env.OPENGYM_OPTIONS_FILE || '/data/options.json';
const { resolved, problems } = resolveOptionsFile(optionsFile);
if (!resolved) {
  for (const p of problems) console.error(`openGym gateway: ${p}`);
  process.exit(1);
}

const stateDir = env.GATEWAY_STATE_DIR || '/data/gateway';
const integrationToken = ensureIntegrationToken(stateDir);

// Upstream's own gym rules, from the source the image ships for its MCP server. Loaded on first
// use: a release that moved them turns the two gym routes into an error, not the whole add-on.
const upstreamLibDir = env.UPSTREAM_LIB_DIR || '/opt/opengym-mcp/frontend/src/lib';
let gymLibLoad = null;
const gymLib = () => (gymLibLoad ||= loadGymLib(upstreamLibDir).catch(err => {
  console.error(`openGym gateway: gym support is unavailable: ${err.message}`);
  return null;
}));

// "Today's routine" is upstream's own rule (the one its reminders use), imported from the api
// tree rather than copied, so it can never drift. A missing file is a broken image: fail now.
const upstreamApiDir = env.UPSTREAM_API_DIR || '/app';
const { effectiveRoutineId } = await import(pathToFileURL(path.join(upstreamApiDir, 'queue.js')).href);
if (typeof effectiveRoutineId !== 'function') {
  console.error(`openGym gateway: ${upstreamApiDir}/queue.js has no effectiveRoutineId export`);
  process.exit(1);
}

// The calendar's day rules are upstream's feed (api/integrations/calendar.js), loaded on first
// use like the gym rules: a release that moved them breaks only GET /ha/v1/calendar.
let calendarLibLoad = null;
const calendarLib = () => (calendarLibLoad ||= loadCalendarLib(upstreamApiDir).catch(err => {
  console.error(`openGym gateway: the calendar is unavailable: ${err.message}`);
  return null;
}));
// Catalogue exercise names for the summary's personal records, from the same api tree. Optional:
// a release that moved the file names records by exercise id instead of failing the gateway.
let libraryName = null;
try {
  const lib = await import(pathToFileURL(path.join(upstreamApiDir, 'coach', 'core', 'library.js')).href);
  if (typeof lib.libraryName === 'function') libraryName = lib.libraryName;
} catch (err) {
  console.error(`openGym gateway: exercise names are unavailable: ${err.message}`);
}

const apiUrl = env.UPSTREAM_API_URL || 'http://127.0.0.1:3000';
const internal = createInternalClient({ socketPath: env.HA_INTERNAL_SOCKET || '/run/opengym/internal.sock' });
const assistant = createAssistant({ ...readAssistantOptions(optionsFile), stateDir, internal, apiUrl });

const port = env.GATEWAY_PORT ? Number(env.GATEWAY_PORT) : 8099;
const coachOn = readCoachOption(optionsFile);
const coach = createCoach({ enabled: coachOn, stateDir, internal, apiUrl, baseUrl: `http://127.0.0.1:${port}${LLM_PATH}` });
const consent = createAiConsent({ stateDir });
if (coachOn) {
  console.log(`openGym gateway: Coach: requests go to Home Assistant's AI only for profiles that agreed to it in the Coach screen (${consent.count()} so far); everyone else is asked when they next open the Coach`);
}
const llm = createLlmBridge({ enabled: coachOn, key: coach.key, profileFor: handle => internal.coachProfile(handle), consent });
// openGym may still be starting, or have no admin profile yet.
coach.reconcile();
setInterval(coach.reconcile, 30_000).unref();
// A deleted profile's Coach memory goes with it (contract §6.6): soon after start, then hourly.
const sweepMemory = () => sweepDeleted({ dir: env.COACH_MEMORY_DIR || '', internal }).catch(() => {});
setTimeout(sweepMemory, 60_000).unref();
setInterval(sweepMemory, 60 * 60_000).unref();

const handler = createGateway({
  config: {
    directAccess: resolved.DIRECT_ACCESS === 'true',
    webUrl: env.UPSTREAM_WEB_URL || 'http://127.0.0.1:8080',
    apiUrl,
    integrationToken,
    version: env.OPENGYM_HA_VERSION || 'unknown',
    opengymVersion: env.OPENGYM_VERSION || '1.4.1',
    dataDir: env.OPENGYM_DATA_DIR || '/data/opengym',
    envTz: env.TZ || '',
    // The Coach's memory and persona (contract §6.6); unset turns the routes off.
    coachMemoryDir: env.COACH_MEMORY_DIR || '',
  },
  internal,
  assistant,
  llm,
  aiConsent: { store: consent, enabled: coachOn },
  effectiveRoutineId,
  libraryName,
  gymLib,
  calendarLib,
});

const server = createHttpServer(handler);
server.listen(port, '0.0.0.0', () => {
  console.log(`openGym gateway listening on :${server.address().port} (direct access ${resolved.DIRECT_ACCESS === 'true' ? 'on' : 'off'})`);
});

// The entrypoint forwards TERM/INT. Stop accepting, let in-flight requests finish briefly, then
// exit 0 so a normal `docker stop` is a clean stop and not a signal death.
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  setTimeout(() => { server.closeAllConnections(); process.exit(0); }, 5_000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
