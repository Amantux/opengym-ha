// The Coach button (web/ha-coach.js), run in a vm context with a stand-in page: a document whose
// querySelector answers from a table the test fills, so each test says which of upstream's
// elements are there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../web/ha-coach.js', import.meta.url), 'utf8');
const INGRESS = 'https://ha.example:8123/api/hassio_ingress/Zx9_tok-1/';
const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));

function element(tag) {
  const listeners = {};
  return {
    tagName: tag.toUpperCase(), children: [], attrs: {}, hidden: false,
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k] ?? null; },
    appendChild(c) { this.children.push(c); return c; },
    addEventListener(type, fn) { listeners[type] = fn; },
    click() { listeners.click?.(); },
  };
}

class TextArea {
  #value = '';
  events = [];
  get value() { return this.#value; }
  set value(v) { this.#value = v; }
  dispatchEvent(e) { this.events.push(e.type); }
}

async function page({ href = `${INGRESS}#/home`, coach = { enabled: true }, state = {}, dom = {} } = {}) {
  const url = new URL(href);
  const location = { pathname: url.pathname, hash: url.hash };
  const body = element('body');
  const classes = new Set();
  body.classList = { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) };
  const table = { '#tabbar': element('nav'), ...dom };
  const keys = [];
  const window = { addEventListener() {}, dispatchEvent: e => keys.push(e.key) };
  let tick = () => {};
  const document = {
    body, head: element('head'), activeElement: null, createElement: element,
    querySelector: s => table[s] ?? null,
    querySelectorAll: s => (table[s] ? [].concat(table[s]) : []),
  };
  const ctx = vm.createContext({
    window, document, location, console, setTimeout, Date,
    setInterval: fn => { tick = fn; },
    localStorage: { getItem: () => JSON.stringify(state) },
    fetch: async () => ({ ok: true, json: async () => ({ coach }) }),
    HTMLTextAreaElement: TextArea,
    Event: class { constructor(type) { this.type = type; } },
    KeyboardEvent: class { constructor(type, init) { this.key = init.key; } },
  });
  vm.runInContext(SOURCE, ctx);
  vm.runInContext(SOURCE, ctx); // twice, as a reloaded script would: one button only
  await settle();
  tick();
  const box = body.children[0];
  const [chat, main] = box ? box.children : [];
  return { box, chat, main, body, classes, location, table, keys, tick: () => tick() };
}

/** An element upstream renders: an icon whose closest button or menu item counts its taps. */
function tappable(log, name, extra) {
  const target = { classList: { contains: () => false }, click: () => { log.push(name); extra?.(); } };
  return { closest: s => (s === '[inert]' ? null : target) };
}

const workout = (sets, consent = { agreedAt: 1 }) => ({
  coach: { consent },
  active: { cur: 0, entries: sets.map(done => ({ sets: [{ phase: 'warmup' }, { done }] })) },
});

test('outside ingress it adds nothing', async () => {
  const { body } = await page({ href: 'https://gym.example.com/#/home' });
  assert.equal(body.children.length, 0);
});

test('shown only with an enabled Coach, the module on, and on a listed screen', async () => {
  const on = await page();
  assert.equal(on.body.children.length, 1);
  assert.equal(on.box.hidden, false);
  assert.equal(on.chat.hidden, true, 'the second button is for the workout only');
  assert.ok(on.classes.has('og-coach-on'), 'the page gets room under the button');
  for (const [why, opts] of [
    ['no Coach', { coach: null }],
    ['Coach switched off', { coach: { enabled: false } }],
    ['module off', { state: { modules: { coach: false } } }],
    ['the chat itself', { href: `${INGRESS}#/coach` }],
    ['admin', { href: `${INGRESS}#/admin` }],
    ['sign-in screen (no tab bar)', { dom: { '#tabbar': null } }],
  ]) {
    const off = await page(opts);
    assert.equal(off.box.hidden, true, why);
    assert.ok(!off.classes.has('og-coach-on'), why);
  }
});

test('from a routine it opens the chat and fills, but does not send, the message box', async () => {
  const p = await page({ href: `${INGRESS}#/plan/r/r1`, state: { routines: [{ id: 'r1', name: 'Push Day' }] } });
  const area = new TextArea();
  p.table['.chat .composer-in textarea'] = area;
  p.main.click();
  assert.equal(p.location.hash, '#/coach');
  assert.equal(area.value, 'About my routine \u201cPush Day\u201d: ');
  assert.deepEqual(area.events, ['input'], 'told React; no key or click that would send');
});

test('a message already typed is left alone, and other screens fill nothing', async () => {
  for (const href of [`${INGRESS}#/plan/r/r1`, `${INGRESS}#/plan`]) {
    const p = await page({ href, state: { routines: [{ id: 'r1', name: 'Push Day' }] } });
    const area = new TextArea();
    area.value = href.endsWith('/plan') ? '' : 'half a question';
    const before = area.value;
    p.table['.chat .composer-in textarea'] = area;
    p.main.click();
    assert.equal(area.value, before, href);
  }
});

test('in a workout it taps the exercise\'s ⋯ and then "Ask the Coach"', async () => {
  const log = [];
  const state = workout([false, false]);
  const p = await page({ href: `${INGRESS}#/workout`, state, dom: { '#tabbar': null, '.whdr': element('div') } });
  assert.equal(p.box.hidden, false);
  assert.equal(p.chat.hidden, false);
  p.table['.focus-card-header [data-icon="more"], .exhd [data-icon="more"]'] = tappable(log, 'more', () => {
    p.table['#modal-root .menu-item [data-icon="sparkles"]'] = tappable(log, 'ask');
  });
  p.main.click();
  await settle(120);
  assert.deepEqual(log, ['more', 'ask']);
  assert.equal(p.location.hash, '#/workout', 'it stays on the workout');
});

test('the current exercise finished: the first one with sets left', async () => {
  const log = [];
  const p = await page({ href: `${INGRESS}#/workout`, state: workout([true, false]), dom: { '.whdr': element('div') } });
  const more = name => ({ closest: () => null, querySelector: () => tappable(log, name) });
  p.table['.ss-ex[data-exidx="0"]'] = more('first');
  p.table['.ss-ex[data-exidx="1"]'] = more('second');
  p.main.click();
  assert.deepEqual(log, ['second']);
});

test('without the sheet it opens the chat: no elements, nothing left, or not agreed yet', async () => {
  const log = [];
  for (const [why, state] of [
    ['upstream moved its markup', workout([false])],
    ['every set done', workout([true])],
    ['no data-sharing agreement', workout([false], null)],
  ]) {
    const p = await page({ href: `${INGRESS}#/workout`, state, dom: { '.whdr': element('div') } });
    if (why !== 'upstream moved its markup') p.table['.focus-card-header [data-icon="more"], .exhd [data-icon="more"]'] = tappable(log, why);
    p.main.click();
    await settle(450);
    assert.equal(p.location.hash, '#/coach', why);
  }
  assert.deepEqual(log, []);
});

test('in a workout it sits beside the exercise\'s ⋯, covering nothing', async () => {
  const p = await page({ href: `${INGRESS}#/workout`, state: workout([false]), dom: { '.whdr': element('div') } });
  const header = { children: [], insertBefore(node, before) { this.children = [node, before]; node.parentNode = this; node.nextSibling = before; } };
  const more = { parentNode: header };
  p.table['.focus-card-header [data-icon="more"], .exhd [data-icon="more"]'] = { closest: s => (s === '[inert]' ? null : more) };
  p.tick();
  assert.equal(header.children[1], more);
  assert.equal(header.children[0].id, 'og-coach-row');
  assert.equal(p.box.hidden, true, 'no floating button');
  assert.ok(!p.classes.has('og-coach-on'));
});
