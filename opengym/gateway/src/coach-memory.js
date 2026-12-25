// The Coach's memory and persona (contract §6.6): two markdown documents per openGym profile,
// MEMORY.md and SOUL.md, plus settings.json ({"soul": bool}), in <dir>/<uid>/. The gateway is
// the only writer; the api reads them for a Coach job of that same profile (patch 0002,
// api/coach/ha-memory.js), so they reach the Coach whichever provider it uses.
//
// The routes serve the profile of the request's own identity and nothing else:
//   ingress   the HA user the Supervisor names (X-Remote-User-Id, trusted from the ingress peer
//             only; the caller checks the peer), mapped to its profile by the internal listener
//   direct    (external_url mode) upstream's own session: the request's cookie, asked of the
//             api's GET /api/me. Never an Authorization header, so no API token or phone bearer.
// A profile id is never taken from the request. No identity, or a disabled profile: refused.
//
//   GET  /ha/coach-memory          -> { memory, soul, soul_enabled, limits, soul_template }
//   PUT  /ha/coach-memory/memory   text/markdown body, or JSON { "text": "...", "base"?: memory_etag }
//   POST /ha/coach-memory/memory/append  JSON { "text": "..." }: one dated bullet under
//                                  "## Saved from Coach chats" (a note saved from a Coach answer)
//   PUT  /ha/coach-memory/soul     the same
//   PUT  /ha/coach-memory/settings JSON { "soul_enabled": bool }
//
// A PUT or POST needs a JSON or text/markdown Content-Type (neither can be sent cross-site without
// a CORS preflight, which nothing here answers) and is refused when the browser says it is cross-site.
//
// The gateway is one node process (server.js, no cluster or workers), and every read-modify-write
// of MEMORY.md below (the append, and a PUT's base check) runs from its read to its rename with no
// await in between, so two requests for the same profile can never interleave there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { InternalUnavailable } from './internal.js';
import { utf8FromHeader } from './ingress.js';
import { sendJson } from './json.js';

export const COACH_MEMORY_PATH = '/ha/coach-memory';
export const LIMITS = Object.freeze({ memory: 8000, soul: 4000 });
export const NOTE_LIMIT = 600;
export const SAVED_HEADING = '## Saved from Coach chats';
const FILES = { memory: 'MEMORY.md', soul: 'SOUL.md' };
// The same characters upstream's ids are made of (base64url), and api/coach/ha-memory.js's.
const UID = /^[A-Za-z0-9_-]{1,64}$/;
// C0/C1 controls and DEL except tab and newline; a CR goes (CRLF becomes LF).
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export const SOUL_TEMPLATE = `# How to coach me

## Who you are coaching
- (Your age range, training background, and what you are training for.)

## How to talk to me
- Be direct and brief. Give me the one thing to change first.
- Explain why in one sentence, not a paragraph.

## What matters most
- Consistency over perfect sessions. I train to feel good and stay strong.

## Never do
- Never suggest training through sharp pain.
- (Anything else you never want suggested.)
`;

const ERR = {
  noIdentity: { error: 'Could not tell who you are. Open openGym from the Home Assistant sidebar (or sign in to openGym), then try again.' },
  disabled: { error: 'This openGym profile is disabled. Ask the openGym admin to enable it.' },
  unavailable: { error: 'openGym is not responding. Try again in a moment.' },
  notFound: { error: 'not found' },
  crossSite: { error: 'This request came from another site and was refused.' },
  type: { error: 'Send the text as text/markdown or as JSON {"text": "..."}.' },
  badJson: { error: 'The request body is not valid JSON.' },
  badSetting: { error: 'Send JSON {"soul_enabled": true} or {"soul_enabled": false}.' },
  storage: { error: 'Could not save. The add-on could not write to its data folder; check the add-on log.' },
  readFailed: { error: 'Could not read the Coach memory from the add-on\'s data folder; check the add-on log.' },
  aborted: { error: 'The upload was cut off. Try again.' },
  noteType: { error: 'Send JSON {"text": "..."}.' },
  noteEmpty: { error: `Write the note to save, 1 to ${NOTE_LIMIT} characters.` },
  noteLong: { error: `A note can be at most ${NOTE_LIMIT} characters. Shorten it to the one fact worth keeping, then save again.`, limit: NOTE_LIMIT },
  memoryFull: { error: `Coach memory is full (${LIMITS.memory.toLocaleString('en')} characters), so this note was not saved. Open Coach memory, remove what is no longer true, then save the note again.`, limit: LIMITS.memory },
  changed: { error: 'Coach memory changed since you opened it, for example a note saved from the Coach chat, so this was not saved. Copy your changes, close and reopen Coach memory, then make them again.' },
};
const tooLong = which => ({ error: `${which === 'soul' ? 'The persona' : 'The memory'} is longer than ${LIMITS[which].toLocaleString('en')} characters. Shorten it, then save again.`, limit: LIMITS[which] });

class BodyError extends Error {
  constructor(status, body) { super('body'); this.status = status; this.body = body; }
}

/** The request body, refused with 413 once it passes `maxBytes` (counted while reading). */
function readBody(req, maxBytes, over) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        req.resume(); // drain, so the client reads the 413 instead of a reset
        reject(new BodyError(413, over));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    // A client gone mid-body is not a storage problem: its own error, not an fs code.
    req.on('error', () => { if (!done) { done = true; reject(new BodyError(400, ERR.aborted)); } });
  });
}

const sameHost = (origin, host) => { try { return new URL(origin).host === String(host || ''); } catch { return false; } };

const mediaType = req => String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();

/** <base>/<uid>, or null for an id that is not one of upstream's (and so could name anything). */
export function profileDir(base, uid) {
  if (!base || typeof uid !== 'string' || !UID.test(uid)) return null;
  const root = path.resolve(base);
  const dir = path.resolve(root, uid);
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) return null;
  return dir;
}

export const clean = text => String(text).replace(/\r\n?/g, '\n').replace(CONTROL, '');

/** A short fingerprint of the memory text as GET serves it, so a PUT can say which text it replaces. */
export const etagOf = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);

/** A note as one markdown bullet's body: blank lines dropped, later lines indented as its continuation. */
function noteBody(text) {
  return text.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l.trim()).join('\n  ');
}

/**
 * MEMORY.md with `body` appended as "- YYYY-MM-DD: body" at the end of the "## Saved from Coach
 * chats" section (made once, at the end of the document, when missing).
 * -> { text } or { duplicate: true } when the same note is already under that heading.
 */
export function appendNote(memory, body, day) {
  const lines = memory.split('\n');
  const start = lines.findIndex(l => l.trimEnd() === SAVED_HEADING);
  if (start === -1) {
    const lead = memory.replace(/\s+$/, '');
    return { text: `${lead ? lead + '\n\n' : ''}${SAVED_HEADING}\n\n- ${day}: ${body}\n` };
  }
  let end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
  if (end === -1) end = lines.length;
  // The section's bullets: "- " starts one, an indented line continues it.
  const bullets = [];
  for (const l of lines.slice(start + 1, end)) {
    if (l.startsWith('- ')) bullets.push(l);
    else if (l.startsWith('  ') && l.trim() && bullets.length) bullets[bullets.length - 1] += '\n' + l;
  }
  const same = bullets.some(b => b.replace(/^- \d{4}-\d{2}-\d{2}: /, '') === body);
  if (same) return { duplicate: true };
  const section = lines.slice(0, end).join('\n').replace(/\s+$/, '');
  const rest = lines.slice(end).join('\n');
  return { text: `${section}\n- ${day}: ${body}\n${rest ? '\n' + rest : ''}` };
}

/** A regular file's text ('' when missing); never follows a symlink. */
function readFile(file, maxBytes) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw e;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return '';
    const buf = Buffer.alloc(maxBytes);
    let got = 0;
    for (let n; got < buf.length && (n = fs.readSync(fd, buf, got, buf.length - got, null)) > 0;) got += n;
    return buf.subarray(0, got).toString('utf8');
  } finally { fs.closeSync(fd); }
}

/** Temporary file in the same directory, then rename: a reader sees the old or the new file, never half. */
export function writeAtomic(dir, name, text) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, text); // loops until every byte is written
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  try { fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

export function readDocs(dir) {
  const memory = clean(readFile(path.join(dir, FILES.memory), LIMITS.memory * 3 + 3)).slice(0, LIMITS.memory);
  const soul = clean(readFile(path.join(dir, FILES.soul), LIMITS.soul * 3 + 3)).slice(0, LIMITS.soul);
  let soulEnabled = false;
  try { soulEnabled = JSON.parse(readFile(path.join(dir, 'settings.json'), 1024) || '{}').soul === true; } catch { /* off */ }
  return { memory, soul, soul_enabled: soulEnabled };
}

/** GET /api/me with the browser's own session cookie only -> the profile id, or null. */
export function sessionProfile(apiUrl, cookie, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    if (!cookie) return resolve(null);
    const req = http.request(new URL('/api/me', apiUrl), { method: 'GET', headers: { Cookie: cookie }, timeout: timeoutMs }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', c => { size += c.length; if (size > 64 * 1024) req.destroy(); else chunks.push(c); });
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) return resolve(null);
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* null */ }
        const id = res.statusCode === 200 && json && json.user && json.user.id;
        if (typeof id === 'string') return resolve(id);
        reject(new InternalUnavailable());
      });
      res.on('error', () => reject(new InternalUnavailable()));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => reject(new InternalUnavailable()));
    req.end();
  });
}

/**
 * Removes the folders of profiles that no longer exist (an account deleted in openGym), so their
 * notes do not outlive them on disk and in backups. The folders are listed BEFORE the profiles
 * are asked for: a folder is only ever written for a profile that already exists, so one that is
 * listed and missing from the answer belongs to a deleted profile, never to a new one. Any
 * failure to ask removes nothing. -> the number removed.
 */
export async function sweepDeleted({ dir, internal, log = console }) {
  if (!dir) return 0;
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return 0; }
  if (!names.length) return 0;
  let users;
  try { users = await internal.users(); } catch { return 0; }
  if (!Array.isArray(users) || !users.length) return 0; // openGym never answers "no profiles" for a live instance
  const live = new Set(users.map(u => u.id));
  let removed = 0;
  for (const name of names) {
    const pdir = profileDir(dir, name);
    if (!pdir || live.has(name)) continue;
    try { fs.rmSync(pdir, { recursive: true, force: true }); removed += 1; } catch { /* next time */ }
  }
  if (removed) log.log(`openGym gateway: removed the Coach memory of ${removed} deleted profile(s)`);
  return removed;
}

/**
 * The route handler. `dir`: the documents' base directory (falsy: the feature is off, 404).
 * `internal`: createInternalClient(). `apiUrl`: upstream's api, for the direct-access session.
 */
export function createCoachMemory({ dir, internal, apiUrl, log = console, now = () => Date.now() }) {
  // { uid } or { status, body } for a refusal. `via`: 'ingress' or 'direct'.
  async function whoIs(req, via) {
    if (via === 'ingress') {
      const haUserId = req.headers['x-remote-user-id'];
      if (!haUserId) return { status: 401, body: ERR.noIdentity };
      const name = utf8FromHeader(req.headers['x-remote-user-display-name'] || req.headers['x-remote-user-name'] || '');
      const session = await internal.haSession(haUserId, name);
      if (session.user.disabled === true || !session.token) return { status: 403, body: ERR.disabled };
      return { uid: session.user.id };
    }
    // Direct access: upstream's own sign-in. Only the cookie, never Authorization.
    const uid = await sessionProfile(apiUrl, req.headers.cookie);
    return uid ? { uid } : { status: 401, body: ERR.noIdentity };
  }

  async function putText(req, res, pdir, which) {
    const type = mediaType(req);
    if (type !== 'text/markdown' && type !== 'application/json') { req.resume(); return sendJson(res, 415, ERR.type); }
    // A UTF-16 unit is at most 3 bytes of UTF-8, or 6 as a JSON \u escape.
    const max = type === 'application/json' ? LIMITS[which] * 6 + 64 : LIMITS[which] * 3;
    const raw = await readBody(req, max, tooLong(which));
    let text = raw;
    let base = null; // the memory_etag of the text this replaces, when the client sends one
    if (type === 'application/json') {
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, ERR.badJson); }
      if (!body || typeof body.text !== 'string') return sendJson(res, 400, ERR.type);
      text = body.text;
      if (typeof body.base === 'string') base = body.base;
    }
    text = clean(text);
    if (text.length > LIMITS[which]) return sendJson(res, 413, tooLong(which));
    // From here to the rename: no await (see the top of the file).
    if (which === 'memory' && typeof base === 'string' && base !== etagOf(readDocs(pdir).memory)) return sendJson(res, 409, ERR.changed);
    writeAtomic(pdir, FILES[which], text);
    return sendJson(res, 200, { ok: true, [which]: text, length: text.length, limit: LIMITS[which], ...(which === 'memory' ? { memory_etag: etagOf(text) } : {}) });
  }

  async function appendMemory(req, res, pdir) {
    if (mediaType(req) !== 'application/json') { req.resume(); return sendJson(res, 415, ERR.noteType); }
    const raw = await readBody(req, NOTE_LIMIT * 6 + 64, ERR.noteLong);
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, ERR.badJson); }
    if (!body || typeof body.text !== 'string') return sendJson(res, 400, ERR.noteType);
    const note = clean(body.text).trim();
    if (!note) return sendJson(res, 400, ERR.noteEmpty);
    if (note.length > NOTE_LIMIT) return sendJson(res, 413, ERR.noteLong);
    // The date is UTC, like every date the gateway writes.
    const day = new Date(now()).toISOString().slice(0, 10);
    // From the read to the rename: no await (see the top of the file). The file as it is, not
    // cut to the limit, so nothing already there is ever dropped.
    const current = clean(readFile(path.join(pdir, FILES.memory), LIMITS.memory * 3 + 3));
    const out = appendNote(current, noteBody(note), day);
    if (out.duplicate) {
      return sendJson(res, 200, { ok: true, duplicate: true, memory: current, memory_etag: etagOf(current), length: current.length, limit: LIMITS.memory });
    }
    if (out.text.length > LIMITS.memory) return sendJson(res, 409, ERR.memoryFull);
    writeAtomic(pdir, FILES.memory, out.text);
    return sendJson(res, 200, { ok: true, duplicate: false, memory: out.text, memory_etag: etagOf(out.text), length: out.text.length, limit: LIMITS.memory });
  }

  async function putSettings(req, res, pdir) {
    if (mediaType(req) !== 'application/json') { req.resume(); return sendJson(res, 415, ERR.badSetting); }
    const raw = await readBody(req, 1024, ERR.badSetting);
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, ERR.badJson); }
    if (!body || typeof body.soul_enabled !== 'boolean') return sendJson(res, 400, ERR.badSetting);
    writeAtomic(pdir, 'settings.json', JSON.stringify({ soul: body.soul_enabled }) + '\n');
    return sendJson(res, 200, { ok: true, soul_enabled: body.soul_enabled });
  }

  return async function route(req, res, pathname, via) {
    // A refusal before the body was read drains it, so the client gets the answer, not a reset.
    // A body the client is still sending also closes the connection, so it is never reused mid-body.
    const hasBody = () => !req.complete && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined);
    const refuse = (status, body) => {
      const extra = hasBody() ? { Connection: 'close' } : {};
      req.resume();
      return sendJson(res, status, body, extra);
    };
    if (!dir) return refuse(404, ERR.notFound);
    const sub = pathname === COACH_MEMORY_PATH ? '' : pathname.slice(COACH_MEMORY_PATH.length);
    const known = (sub === '' && req.method === 'GET') || (req.method === 'PUT' && ['/memory', '/soul', '/settings'].includes(sub))
      || (req.method === 'POST' && sub === '/memory/append');
    if (!known) return refuse(404, ERR.notFound);
    const site = req.headers['sec-fetch-site'];
    if (req.method !== 'GET' && site && site !== 'same-origin') return refuse(403, ERR.crossSite);
    // No Sec-Fetch-Site (an older browser): an Origin, when sent, must be this host.
    if (req.method !== 'GET' && !site && req.headers.origin && !sameHost(req.headers.origin, req.headers.host)) return refuse(403, ERR.crossSite);
    try {
      const who = await whoIs(req, via);
      if (!who.uid) return refuse(who.status, who.body);
      const pdir = profileDir(dir, who.uid);
      if (!pdir) {
        log.error('openGym gateway: coach memory: a profile id of an unexpected shape was refused');
        return refuse(403, ERR.noIdentity);
      }
      if (req.method === 'GET') {
        const docs = readDocs(pdir);
        return sendJson(res, 200, { ...docs, memory_etag: etagOf(docs.memory), limits: LIMITS, soul_template: SOUL_TEMPLATE });
      }
      if (sub === '/memory/append') return await appendMemory(req, res, pdir);
      if (sub === '/settings') return await putSettings(req, res, pdir);
      // One of the two document names, never a string taken from the request path.
      return await putText(req, res, pdir, sub === '/soul' ? 'soul' : 'memory');
    } catch (err) {
      if (err instanceof BodyError) return sendJson(res, err.status, err.body);
      if (err instanceof InternalUnavailable) return refuse(502, ERR.unavailable);
      if (err && typeof err.code === 'string' && /^E[A-Z]+$/.test(err.code)) {
        log.error(`openGym gateway: coach memory: storage error ${err.code}`);
        return sendJson(res, 500, req.method === 'GET' ? ERR.readFailed : ERR.storage);
      }
      throw err;
    }
  };
}
