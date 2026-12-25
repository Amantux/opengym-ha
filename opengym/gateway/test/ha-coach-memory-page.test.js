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
  contains(n) { while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  closest(sel) { let e = this; while (e) { if (sel === '[hidden]' ? e.hidden : e.matches(sel)) return e; e = e.parentNode; } return null; }
  set innerHTML(v) { this.html = v; }
}
let doc;

function page({ hash = '#/coach', header = true, responses = {}, selection = null } = {}) {
  const calls = [];
  const head = new El('head');
  const body = new El('body');
  let hdr = null, msgs = null;
  if (header) {
    const chat = new El('div'); chat.className = 'narrow chat';
    hdr = new El('div'); hdr.className = 'chat-hdr';
    const back = new El('button'); back.className = 'iconbtn';
    const more = new El('button'); more.className = 'iconbtn'; more.id = 'more';
    hdr.appendChild(back); hdr.appendChild(more); chat.appendChild(hdr);
    msgs = new El('div'); msgs.className = 'msgs';
    chat.appendChild(msgs); body.appendChild(chat);
  }
  const docListeners = {};
  doc = {
    head, body, activeElement: null,
    createElement: t => new El(t),
    createTextNode: t => Object.assign(new El('#text'), { textContent: t }),
    getElementById: id => body.all().find(e => e.id === id) || null,
    querySelector: s => (s === '.chat .chat-hdr' ? hdr : s === '.chat .msgs' ? msgs : null),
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
  const window = { confirm: () => true, getSelection: () => selection && selection() };
  const observers = [];
  class MutationObserver {
    constructor(fn) { this.fn = fn; observers.push(this); }
    observe(node, opts) { this.node = node; this.opts = opts; }
    disconnect() { this.node = null; }
  }
  const mutate = () => observers.forEach(o => o.node && o.fn([]));
  const ctx = vm.createContext({ window, document: doc, location: { hash }, console, setTimeout, clearTimeout, fetch, MutationObserver, setInterval: fn => { tick = fn; } });
  vm.runInContext(SOURCE, ctx);
  vm.runInContext(SOURCE, ctx); // twice, as a reloaded script would
  tick();
  const sheet = () => body.all().find(e => e.id === 'og-mem') || null;
  const q = sel => sheet()?.all().find(e => e.matches(sel) || e.className === sel) || null;
  return { calls, body, hdr, msgs, mutate, observers, tick, sheet, q, doc, window, opener: () => doc.getElementById('og-mem-open') };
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

// ---- "Save to memory" on a Coach answer ---------------------------------------------------

// Upstream's markup (views/CoachChat.jsx): Bubble -> <div class="msg ROLE"><div class="bub">…</div></div>.
function bubble(role, text, bubCls = 'bub') {
  const m = new El('div'); m.className = 'msg ' + role;
  const b = new El('div'); b.className = bubCls; b.textContent = text;
  m.appendChild(b);
  return { m, b };
}
const controlOf = m => m.children.find(c => c.className === 'og-note') || null;
const inNote = (m, cls) => controlOf(m).all().find(e => e.className.split(' ')[0] === cls || e.tagName === cls) || null;

function chatPage(opts) {
  const p = page(opts);
  const greeting = bubble('coach', 'Hi, I’m your Coach.');
  p.msgs.appendChild(greeting.m);
  p.tick(); // starts watching the list
  return { ...p, greeting, add: (...a) => { const x = bubble(...a); p.msgs.appendChild(x.m); p.mutate(); return x; } };
}

test('a Coach answer gets "Save to memory"; the person’s message, the greeting, typing, errors and cards do not', () => {
  const p = chatPage();
  assert.equal(p.observers.length, 1);
  assert.equal(p.observers[0].opts.childList, true);
  assert.notEqual(p.observers[0].opts.subtree, true, 'the list only, not every node in it');
  const mine = p.add('user', 'How should I deload?');
  const answer = p.add('coach', 'Keep the sets, halve the weight.');
  const typing = p.add('coach', '', 'bub typing');
  const error = p.add('coach', 'The Coach could not answer.', 'bub err');
  const card = new El('div'); card.className = 'msg coach';
  const pcard = new El('div'); pcard.className = 'pcard'; pcard.textContent = 'Your plan';
  card.appendChild(pcard); p.msgs.appendChild(card); p.mutate();
  assert.ok(controlOf(answer.m), 'the answer has the control');
  assert.equal(inNote(answer.m, 'og-note-btn').getAttribute('aria-expanded'), 'false');
  for (const [name, x] of [['mine', mine.m], ['greeting', p.greeting.m], ['typing', typing.m], ['error', error.m], ['card', card]]) {
    assert.equal(controlOf(x), null, name);
  }
  p.mutate(); p.tick();
  assert.equal(answer.m.children.filter(c => c.className === 'og-note').length, 1, 'idempotent');
});

test('clicking opens an editor with the answer (cut to 600), Save posts the edited text and says so', async () => {
  let release;
  const posts = [];
  const p = chatPage({ responses: {
    'POST ha/coach-memory/memory/append': init => { posts.push(JSON.parse(init.body)); return new Promise(r => { release = () => r([200, { ok: true, duplicate: false, memory: 'x', length: 1, limit: 8000 }]); }); },
  } });
  const long = 'Deload: keep the sets, halve the weight. ' + 'z'.repeat(700);
  const a = p.add('coach', long);
  inNote(a.m, 'og-note-btn').click();
  const box = inNote(a.m, 'TEXTAREA');
  assert.equal(inNote(a.m, 'og-note-ed').hidden, false);
  assert.equal(box.value, long.slice(0, 600));
  assert.equal(p.doc.activeElement, box);
  assert.match(inNote(a.m, 'og-note-count').textContent, /^600 \/ 600 characters$/);
  box.value = 'Deload: keep the sets, halve the weight.'; box.fire('input');
  const save = inNote(a.m, 'og-note-save');
  save.click();
  assert.equal(save.textContent, 'Saving\u2026');
  assert.equal(save.disabled, true);
  const call = p.calls.find(c => c.method === 'POST');
  assert.equal(call.url, 'ha/coach-memory/memory/append');
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.deepEqual(posts, [{ text: 'Deload: keep the sets, halve the weight.' }]);
  release();
  await settle();
  assert.equal(inNote(a.m, 'og-note-ed').hidden, true);
  assert.equal(inNote(a.m, 'og-note-btn').all().find(e => e.tagName === 'SPAN').textContent, 'Saved to memory');
});

test('a selection inside the answer pre-fills the editor; Esc cancels without posting', () => {
  let a;
  const p = chatPage({ selection: () => ({ isCollapsed: false, rangeCount: 1, anchorNode: a.b, focusNode: a.b, toString: () => ' halve the weight ' }) });
  a = p.add('coach', 'Keep the sets, halve the weight.');
  inNote(a.m, 'og-note-btn').click();
  assert.equal(inNote(a.m, 'TEXTAREA').value, 'halve the weight');
  inNote(a.m, 'og-note-ed').fire('keydown', { key: 'Escape' });
  assert.equal(inNote(a.m, 'og-note-ed').hidden, true);
  assert.equal(p.doc.activeElement, inNote(a.m, 'og-note-btn'));
  assert.equal(p.calls.filter(c => c.method === 'POST').length, 0);
});

test('duplicate says "Already in memory"; memory full shows the message and opens the sheet', async () => {
  let full = false;
  const p = chatPage({ responses: {
    'POST ha/coach-memory/memory/append': async () => (full
      ? [409, { error: 'Coach memory is full (8,000 characters), so this note was not saved. Open Coach memory, remove what is no longer true, then save the note again.' }]
      : [200, { ok: true, duplicate: true, memory: 'x' }]),
    'GET ha/coach-memory': GET('- old'),
  } });
  const a = p.add('coach', 'Hotel gym only.');
  inNote(a.m, 'og-note-btn').click();
  inNote(a.m, 'og-note-save').click();
  await settle();
  assert.equal(inNote(a.m, 'og-note-btn').all().find(e => e.tagName === 'SPAN').textContent, 'Already in memory');
  full = true;
  inNote(a.m, 'og-note-btn').click();
  inNote(a.m, 'og-note-save').click();
  await settle();
  const msg = inNote(a.m, 'og-note-msg');
  assert.match(msg.textContent, /Coach memory is full/);
  assert.equal(inNote(a.m, 'TEXTAREA').value, 'Hotel gym only.', 'the note is kept');
  msg.children.find(c => c.className === 'og-note-open').click();
  assert.ok(p.sheet(), 'the memory sheet opens');
});

test('another failure says what happened and keeps the note', async () => {
  const p = chatPage({ responses: {} });
  const a = p.add('coach', 'Hotel gym only.');
  inNote(a.m, 'og-note-btn').click();
  inNote(a.m, 'og-note-save').click();
  await settle();
  assert.match(inNote(a.m, 'og-note-msg').textContent, /Could not reach openGym.*Your note is still here/);
  assert.equal(inNote(a.m, 'og-note-save').disabled, false, 'it can be tried again');
});

test('an open Memory tab shows an appended note; its Save sends the base so a stale one cannot overwrite', async () => {
  const puts = [];
  const p = chatPage({ responses: {
    'GET ha/coach-memory': async () => [200, { memory: '- old', soul: '', soul_enabled: false, memory_etag: 'e1', limits: { memory: 8000, soul: 4000 } }],
    'POST ha/coach-memory/memory/append': async () => [200, { ok: true, duplicate: false, memory: '- old\n\n## Saved from Coach chats\n\n- 2026-12-24: hotel', memory_etag: 'e2' }],
    'PUT ha/coach-memory/memory': async init => { puts.push(JSON.parse(init.body)); return [200, { ok: true, memory: JSON.parse(init.body).text, memory_etag: 'e3' }]; },
  } });
  const a = p.add('coach', 'hotel');
  p.opener().click();
  await settle();
  inNote(a.m, 'og-note-btn').click();
  inNote(a.m, 'og-note-save').click();
  await settle();
  const area = p.q('textarea');
  assert.match(area.value, /- 2026-12-24: hotel$/, 'the sheet shows the appended note');
  area.value += '\n- more'; area.fire('input');
  p.q('og-save').click();
  await settle();
  assert.equal(puts[0].base, 'e2', 'the base is the text the sheet shows');
});

test('unsaved edits in the open sheet are kept and still carry the old base (the server then refuses)', async () => {
  const puts = [];
  const p = chatPage({ responses: {
    'GET ha/coach-memory': async () => [200, { memory: '- old', soul: '', soul_enabled: false, memory_etag: 'e1', limits: { memory: 8000, soul: 4000 } }],
    'POST ha/coach-memory/memory/append': async () => [200, { ok: true, duplicate: false, memory: '- old\n- note', memory_etag: 'e2' }],
    'PUT ha/coach-memory/memory': async init => { puts.push(JSON.parse(init.body)); return [409, { error: 'Coach memory changed since you opened it, for example a note saved from the Coach chat, so this was not saved. Copy your changes, close and reopen Coach memory, then make them again.' }]; },
  } });
  const a = p.add('coach', 'note');
  p.opener().click();
  await settle();
  const area = p.q('textarea');
  area.value = '- old, edited'; area.fire('input');
  inNote(a.m, 'og-note-btn').click();
  inNote(a.m, 'og-note-save').click();
  await settle();
  assert.equal(area.value, '- old, edited', 'the edit is not replaced');
  p.q('og-save').click();
  await settle();
  assert.equal(puts[0].base, 'e1');
  assert.match(p.q('og-msg err').textContent, /changed since you opened it.*Your text is still here/);
});
