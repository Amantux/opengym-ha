// The Coach memory sheet (web/ha-coach-memory.js), run in a vm context with a small stand-in DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../web/ha-coach-memory.js', import.meta.url), 'utf8');
const settle = (ms = 10) => new Promise(r => setTimeout(r, ms));

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null; this.attrs = {};
    this.listeners = {}; this.hidden = false; this.disabled = false; this.value = ''; this.textContent = '';
    this.className = ''; this.checked = false; this.id = '';
  }
  get classList() { return { contains: c => this.className.split(/\s+/).includes(c) }; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this; this.children.splice(this.children.indexOf(ref), 0, c); return c;
  }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); c.parentNode = null; return c; }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  fire(t, e = {}) { for (const fn of this.listeners[t] || []) fn({ target: this, preventDefault() {}, stopPropagation() {}, ...e }); }
  click() { if (!this.disabled) this.fire('click'); }
  focus() { doc.activeElement = this; }
  all() { return this.children.flatMap(c => [c, ...c.all()]); }
  matches(sel) {
    return sel.split(',').some(s => {
      const [tag, cls] = s.trim().split('.');
      return this.tagName === tag.toUpperCase() && (!cls || this.classList.contains(cls));
    });
  }
  querySelectorAll(sel) { return this.all().filter(e => e.matches(sel)); }
  closest(sel) { let e = this; while (e) { if (sel === '[hidden]' ? e.hidden : e.matches(sel)) return e; e = e.parentNode; } return null; }
  set innerHTML(v) { this.html = v; }
}
let doc;

function page({ hash = '#/coach', header = true, responses = {} } = {}) {
  const calls = [];
  const head = new El('head');
  const body = new El('body');
  let hdr = null;
  if (header) {
    const chat = new El('div'); chat.className = 'narrow chat';
    hdr = new El('div'); hdr.className = 'chat-hdr';
    const back = new El('button'); back.className = 'iconbtn';
    const more = new El('button'); more.className = 'iconbtn'; more.id = 'more';
    hdr.appendChild(back); hdr.appendChild(more); chat.appendChild(hdr); body.appendChild(chat);
  }
  const docListeners = {};
  doc = {
    head, body, activeElement: null,
    createElement: t => new El(t),
    createTextNode: t => Object.assign(new El('#text'), { textContent: t }),
    getElementById: id => body.all().find(e => e.id === id) || null,
    querySelector: s => (s === '.chat .chat-hdr' ? hdr : null),
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); },
    removeEventListener: (t, fn) => { docListeners[t] = (docListeners[t] || []).filter(f => f !== fn); },
    key: key => (docListeners.keydown || []).forEach(fn => fn({ key, preventDefault() {}, stopPropagation() {} })),
  };
  let tick = () => {};
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const h = responses[`${init.method} ${url}`];
    if (!h) throw new TypeError('network');
    const [status, json] = await h(init);
    return { ok: status >= 200 && status < 300, status, json: async () => json };
  };
  const window = { confirm: () => true };
  const ctx = vm.createContext({ window, document: doc, location: { hash }, console, setTimeout, fetch, setInterval: fn => { tick = fn; } });
  vm.runInContext(SOURCE, ctx);
  vm.runInContext(SOURCE, ctx); // twice, as a reloaded script would
  tick();
  const sheet = () => body.all().find(e => e.id === 'og-mem') || null;
  const q = sel => sheet()?.all().find(e => e.matches(sel) || e.className === sel) || null;
  return { calls, body, hdr, tick, sheet, q, doc, window, opener: () => doc.getElementById('og-mem-open') };
}

const GET = (memory = '', soul = '', soulEnabled = false) => async () => [200, {
  memory, soul, soul_enabled: soulEnabled, limits: { memory: 8000, soul: 4000 }, soul_template: '# How to coach me\n',
}];

test('the button goes into the Coach chat header, before its ⋯, once', () => {
  const p = page();
  const btn = p.opener();
  assert.ok(btn);
  assert.equal(btn.getAttribute('aria-label'), 'Coach memory');
  assert.equal(p.hdr.children.indexOf(btn), p.hdr.children.findIndex(c => c.id === 'more') - 1);
  p.tick();
  assert.equal(p.hdr.children.filter(c => c.id === 'og-mem-open').length, 1);
});

test('no chat header, or another screen: no button and no error', () => {
  assert.equal(page({ header: false }).opener(), null);
  assert.equal(page({ hash: '#/home' }).opener(), null);
});

test('open loads the documents; count, limit and Save with a pending state', async () => {
  let release;
  const p = page({ responses: {
    'GET ha/coach-memory': GET('- left shoulder'),
    'PUT ha/coach-memory/memory': init => new Promise(r => { release = () => r([200, { ok: true, memory: JSON.parse(init.body).text }]); }),
  } });
  p.opener().click();
  await settle();
  const area = p.q('textarea'), save = p.q('og-save'), count = p.q('og-count');
  assert.equal(p.sheet().children[0].getAttribute('role'), 'dialog');
  assert.equal(area.value, '- left shoulder');
  assert.match(count.textContent, /^15 \/ 8,000 characters$/);
  assert.equal(save.disabled, true, 'nothing changed yet');
  area.value = 'x'.repeat(8001); area.fire('input');
  assert.equal(save.disabled, true, 'over the limit');
  assert.match(count.textContent, /1 over/);
  area.value = '- left shoulder\n- hotel gym'; area.fire('input');
  assert.equal(save.disabled, false);
  save.click();
  assert.equal(save.textContent, 'Saving\u2026');
  assert.equal(save.disabled, true);
  const put = p.calls.find(c => c.method === 'PUT');
  assert.equal(put.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(put.body), { text: '- left shoulder\n- hotel gym' });
  release();
  await settle();
  assert.equal(save.textContent, 'Save');
  assert.match(p.q('og-msg ok').textContent, /Memory saved/);
});

test("a refused save shows the server's message and keeps the text", async () => {
  const p = page({ responses: {
    'GET ha/coach-memory': GET(),
    'PUT ha/coach-memory/memory': async () => [413, { error: 'The memory is longer than 8,000 characters. Shorten it, then save again.' }],
  } });
  p.opener().click();
  await settle();
  const area = p.q('textarea');
  area.value = 'abc'; area.fire('input');
  p.q('og-save').click();
  await settle();
  assert.match(p.q('og-msg err').textContent, /longer than 8,000 characters\. Shorten it.*Your text is still here/);
  assert.equal(area.value, 'abc');
});

test('offline: the sheet says so and the page keeps working', async () => {
  const p = page({ responses: {} });
  p.opener().click();
  await settle();
  assert.match(p.q('og-msg err').textContent, /Could not reach openGym/);
  p.doc.key('Escape');
  assert.equal(p.sheet(), null, 'Esc closes');
});

test('turning the persona on saves the setting and offers the starter persona', async () => {
  const puts = [];
  const p = page({ responses: {
    'GET ha/coach-memory': GET('m', '', false),
    'PUT ha/coach-memory/settings': async init => { puts.push(JSON.parse(init.body)); return [200, { ok: true, soul_enabled: JSON.parse(init.body).soul_enabled }]; },
  } });
  p.opener().click();
  await settle();
  const tabs = p.sheet().all().filter(e => e.getAttribute('role') === 'tab');
  tabs[1].click();
  const toggle = p.sheet().all().find(e => e.tagName === 'INPUT');
  assert.equal(toggle.closest('[hidden]'), null, 'the toggle shows on the Persona tab');
  toggle.checked = true; toggle.fire('change');
  await settle();
  assert.deepEqual(puts, [{ soul_enabled: true }]);
  assert.equal(p.q('textarea').value, '# How to coach me\n');
  assert.equal(p.q('og-save').disabled, false, 'the starter persona can be saved');
});
