// The page-side half of the ingress upload tunnel (web/ha-ingress.js), run in a vm context with
// a stand-in XMLHttpRequest that records what the app's upload would actually send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../web/ha-ingress.js', import.meta.url), 'utf8');
const HASH = 'ab'.repeat(32);
const TOKEN_PATH = '/api/hassio_ingress/Zx9_tok-1/';

function page(href) {
  const sent = [];
  class FakeXHR {
    open(method, url) { this.method = method; this.url = url; this.headers = {}; sent.push(this); }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(body) { this.body = body; }
  }
  const location = new URL(href);
  const window = { XMLHttpRequest: FakeXHR };
  const ctx = vm.createContext({ window, location, URL });
  vm.runInContext(SOURCE, ctx);
  // Twice, as a reloaded script would: it must not wrap itself.
  vm.runInContext(SOURCE, ctx);
  return { XHR: FakeXHR, sent };
}

// A Blob is all the script looks at: its size.
const upload = (XHR, method, url, body = { size: 1234 }) => { const x = new XHR(); x.open(method, url); x.send(body); return x; };

test('under ingress, a media PUT goes out as POST with X-OpenGym-Method: PUT', () => {
  const { XHR } = page(`https://ha.example:8123${TOKEN_PATH}#/exercises`);
  for (const url of [`${TOKEN_PATH}api/media/${HASH}`, `https://ha.example:8123${TOKEN_PATH}api/media/${HASH}`]) {
    const x = upload(XHR, 'PUT', url);
    assert.equal(x.method, 'POST', url);
    assert.deepEqual(x.headers, { 'X-OpenGym-Method': 'PUT', 'X-OpenGym-Length': '1234' }, url);
    assert.deepEqual(x.body, { size: 1234 }, 'the body itself goes out unchanged');
  }
  assert.equal(upload(XHR, 'put', `${TOKEN_PATH}api/media/${HASH}`).method, 'POST');
  // A body without a size gets no length: the gateway then sends it on chunked.
  assert.deepEqual(upload(XHR, 'PUT', `${TOKEN_PATH}api/media/${HASH}`, 'text').headers, { 'X-OpenGym-Method': 'PUT' });
  // An XHR re-opened for something else is not still tunnelled.
  const x = new XHR();
  x.open('PUT', `${TOKEN_PATH}api/media/${HASH}`);
  x.open('PUT', `${TOKEN_PATH}api/data`);
  x.send({ size: 9 });
  assert.equal(x.headers['X-OpenGym-Length'], undefined);
});

test('everything else is left exactly as the app opened it', () => {
  const { XHR } = page(`https://ha.example:8123${TOKEN_PATH}`);
  const cases = [
    ['GET', `${TOKEN_PATH}api/media/${HASH}`],            // a download
    ['POST', `${TOKEN_PATH}api/media/missing`],            // the app's own POSTs
    ['PUT', `${TOKEN_PATH}api/data`],                      // the state sync
    ['PUT', `${TOKEN_PATH}api/media/${HASH.slice(2)}`],    // not a sha256
    ['PUT', `${TOKEN_PATH}api/media/${HASH}?x=1`],         // not the bare route
    ['PUT', `/api/hassio_ingress/other/api/media/${HASH}`], // another add-on's ingress path
    ['PUT', `/api/media/${HASH}`],                         // Home Assistant's own API
    ['PUT', `/x${TOKEN_PATH}api/media/${HASH}`],              // not under the ingress root
    ['PUT', `https://elsewhere.example${TOKEN_PATH}api/media/${HASH}`], // another origin
  ];
  for (const [method, url] of cases) {
    const x = upload(XHR, method, url);
    assert.equal(x.method, method, `${method} ${url}`);
    assert.deepEqual(x.headers, {}, `${method} ${url}`);
  }
});

test('outside ingress (direct access) the script changes nothing', () => {
  const { XHR } = page('https://gym.example.com/#/home');
  const x = upload(XHR, 'PUT', `/api/media/${HASH}`);
  assert.equal(x.method, 'PUT');
  assert.deepEqual(x.headers, {});
});

// The script only helps while upstream uploads with an XMLHttpRequest PUT that it looks up at
// call time. A release that switches to fetch() or captures the constructor early would quietly
// bring the 16 MiB limit back, so CI (which sets UPSTREAM_SRC) re-reads the real source.
// A stand-in frame: where it sits on Home Assistant's page, and the styles the script sets.
function framed({ top = 0, bottom = 852, height = 852, path = TOKEN_PATH, frame = true, foreign = false } = {}) {
  const set = {}, on = {};
  const box = { top, bottom, height: bottom - top };
  const parent = { innerHeight: height };
  parent.parent = parent;
  const window = {
    XMLHttpRequest: function () {}, parent, addEventListener: (type, fn) => { on[type] = fn; },
    get frameElement() { if (foreign) throw new Error('cross-origin'); return { getBoundingClientRect: () => box }; },
  };
  window.XMLHttpRequest.prototype = { open() {}, send() {} };
  if (!frame) window.parent = window;
  vm.runInContext(SOURCE, vm.createContext({ window, location: new URL(`https://ha.example:8123${path}`), URL, document: { documentElement: { style: { setProperty: (k, v) => { set[k] = v; } } } } }));
  return { set, box, on };
}

test('in the sidebar panel, the notch and the home bar are not kept clear of twice', () => {
  // An iPhone in Home Assistant's app: its bar (59 + 40 px) above the frame, 34 px left below it.
  const p = framed({ top: 99, bottom: 818 });
  assert.deepEqual(p.set, {
    '--sat': 'max(0px, env(safe-area-inset-top, 0px) - 99px)',
    '--sab': 'max(0px, env(safe-area-inset-bottom, 0px) - 34px)',
  });
  // Turned sideways, or Home Assistant's bar gone: measured again.
  Object.assign(p.box, { top: 0, bottom: 852 });
  p.on.resize();
  assert.equal(p.set['--sat'], 'max(0px, env(safe-area-inset-top, 0px) - 0px)', 'a frame to the edge keeps all of it');
});

test('openGym keeps its own insets on its own page, by direct access, and in a frame it cannot measure', () => {
  assert.deepEqual(framed({ frame: false }).set, {});
  assert.deepEqual(framed({ path: '/' }).set, {});
  assert.deepEqual(framed({ foreign: true }).set, {});
  assert.deepEqual(framed({ top: 0, bottom: 0 }).set, {}, 'not shown yet');
});

test('upstream still uploads media with XMLHttpRequest PUT (when UPSTREAM_SRC is set)', { skip: !process.env.UPSTREAM_SRC && 'UPSTREAM_SRC not set' }, () => {
  const api = fs.readFileSync(new URL(`file://${process.env.UPSTREAM_SRC}/frontend/src/lib/api.js`), 'utf8');
  const upload = api.slice(api.indexOf('export function apiUpload'));
  assert.ok(api.includes('export function apiUpload('), 'apiUpload exists');
  assert.match(upload, /XHR = globalThis\.XMLHttpRequest/, 'the constructor is read at call time');
  assert.match(upload, /xhr\.open\('PUT', mediaUrl\(path\)\)/, 'uploads are an XHR PUT');
  const sync = fs.readFileSync(new URL(`file://${process.env.UPSTREAM_SRC}/frontend/src/lib/media-sync.js`), 'utf8');
  assert.match(sync, /apiUpload\('\/api\/media\/' \+ h,/, 'media sync uploads through apiUpload');
});
