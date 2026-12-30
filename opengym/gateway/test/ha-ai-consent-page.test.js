// The Coach consent banner and sheet (web/ha-ai-consent.js), run in a vm context with a stand-in
// page, against a stand-in gateway that keeps the answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../web/ha-ai-consent.js', import.meta.url), 'utf8');
const INGRESS = 'https://ha.example:8123/api/hassio_ingress/Zx9_tok-1/';
const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));
const BACKEND = { key: 'ai_task.openai|openai_conversation', label: 'Chat (OpenAI)' };
const BACKUP = { key: 'ai_task.spare|ollama', label: 'Spare (Ollama)', consented: false, rejected: false };
const YES = { consented: true, record: { consented_at: '2026-12-01T10:00:00Z', backend_label: BACKEND.label } };
const plain = v => JSON.parse(JSON.stringify(v));

let doc;
function element(tag) {
  const listeners = {};
  return {
    tagName: tag.toUpperCase(), children: [], attrs: {}, id: '', className: '', textContent: '', disabled: false, parentNode: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k] ?? null; },
    get firstChild() { return this.children[0] ?? null; },
    appendChild(c) { return this.insertBefore(c, null); },
    insertBefore(c, ref) {
      c.parentNode?.removeChild(c);
      this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, c);
      c.parentNode = this;
      return c;
    },
    removeChild(c) { this.children = this.children.filter(x => x !== c); c.parentNode = null; return c; },
    remove() { this.parentNode?.removeChild(this); },
    addEventListener(type, fn) { listeners[type] = fn; },
    click() { if (!this.disabled) listeners.click?.(); },
    focus() { doc.activeElement = this; },
    set innerHTML(v) { this.html = v; },
  };
}
const words = el => [el.textContent, ...el.children.map(words)].join('');
const find = (el, pred) => (pred(el) ? el : el.children.map(c => find(c, pred)).find(Boolean) || null);

async function page({ href = `${INGRESS}#/coach`, coach = { enabled: true, provider: 'compatible' }, consent = {}, header = true, answer = null } = {}) {
  const url = new URL(href);
  let view = { enabled: true, backend: BACKEND, backup: null, consented: false, rejected: false, record: null, ...consent };
  const body = element('body');
  const app = body.appendChild(element('div'));
  app.id = 'app';
  app.appendChild(element('main'));
  const hdr = header ? app.children[0].appendChild(element('div')) : null;
  hdr?.appendChild(element('button'));
  const net = { down: false };
  const posts = [], ticks = [], keys = [];
  let menu = null;
  doc = {
    body, head: element('head'), activeElement: null, createElement: element,
    getElementById: id => find(body, e => e.id === id),
    querySelector: q => (q === '.chat .chat-hdr' ? hdr : q === '.chat-menu .sect-b' ? menu : null),
    addEventListener: (type, fn) => { if (type === 'keydown') keys.push(fn); },
    removeEventListener: (type, fn) => { if (type === 'keydown') keys.splice(keys.indexOf(fn), 1); },
    contains: n => !!find(body, e => e === n),
  };
  const clock = { now: Date.parse('2026-12-28T12:00:00Z') };
  const FakeDate = class extends Date { static now() { return clock.now; } };
  const reply = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });
  const ctx = vm.createContext({
    window: { addEventListener() {} }, document: doc, location: { pathname: url.pathname, hash: url.hash }, console, Date: FakeDate,
    setTimeout: (fn, ms) => (ms > 1000 ? 0 : setTimeout(fn, ms)),
    setInterval: (fn, ms) => { if (ms === 500) ticks.push(fn); },
    fetch: async (u, init = {}) => {
      if (net.down) throw new Error('offline');
      if (u === 'api/config') return reply({ coach });
      if (init.method !== 'POST') return reply(view);
      const b = JSON.parse(init.body);
      posts.push({ url: u, body: b, headers: init.headers });
      if (answer) { const [status, more] = answer; view = { ...view, ...more }; return reply({ error: 'x', ...view }, status); }
      const second = view.backup && b.backup_key ? { ...view.backup, consented: b.action === 'agree', rejected: b.action === 'reject' } : view.backup;
      if (b.action === 'withdraw') view = { ...view, consented: false, rejected: true, record: null };
      else if (b.backend_key) view = { ...view, ...(b.action === 'agree' ? { ...YES, rejected: false } : { consented: false, rejected: true }), backup: second };
      else view = { ...view, backup: second };
      return reply(view);
    },
  });
  vm.runInContext(SOURCE, ctx);
  vm.runInContext(SOURCE, ctx); // twice, as a reloaded script would: one of everything
  await settle();
  const tick = () => ticks.forEach(fn => fn());
  const bar = () => doc.getElementById('og-aic-bar');
  const sheet = () => doc.getElementById('og-aic');
  const button = (el, label) => el && find(el, e => e.tagName === 'BUTTON' && e.textContent === label);
  const press = async (el, label) => { button(el, label).click(); await settle(); };
  return { body, app, hdr, posts, ticks, tick, bar, sheet, button, press, clock, net, keys, openMenu: () => { menu = body.appendChild(element('div')); tick(); return menu; } };
}

test('not answered: a banner in the chat header says where the data goes, and Accept sends only what was shown', async () => {
  const p = await page();
  assert.equal(p.bar().parentNode, p.hdr, 'in the header, so it covers nothing');
  assert.equal(p.sheet(), null, 'nothing opens by itself');
  assert.match(words(p.bar()), /Let the Coach use Home Assistant.s AI\?[\s\S]*training data to Chat \(OpenAI\)\. This may be a cloud service/);
  assert.equal(p.ticks.length, 1, 'one of everything, though loaded twice');
  const el = p.bar();
  p.tick();
  assert.equal(p.bar(), el, 'not built again while nothing changed');
  await p.press(p.bar(), 'Accept');
  assert.deepEqual(plain(p.posts), [{ url: 'og-ha/v1/coach-consent', body: { action: 'agree', backend_key: BACKEND.key }, headers: { 'Content-Type': 'application/json' } }]);
  assert.match(words(p.bar()), /^Accepted/);
  p.clock.now += 7000;
  p.tick();
  assert.equal(p.bar(), null, 'then it is gone');
});

test('Reject is kept: the banner says the Coach is off, on the next visit too, and Accept turns it on', async () => {
  const p = await page();
  await p.press(p.bar(), 'Reject');
  assert.deepEqual(plain(p.posts[0].body), { action: 'reject', backend_key: BACKEND.key });
  assert.match(words(p.bar()), /The Coach is off/);
  assert.equal(p.button(p.bar(), 'Reject'), null);
  const later = await page({ consent: { rejected: true } });
  assert.match(words(later.bar()), /You rejected Home Assistant.s AI[\s\S]*Accept to send your training data to Chat \(OpenAI\)/);
  await later.press(later.bar(), 'Accept');
  assert.equal(later.posts[0].body.action, 'agree');
  assert.match(words(later.bar()), /^Accepted/);
});

test('accepted: no banner; the ⋯ menu has a row that opens the sheet, to withdraw', async () => {
  const p = await page({ consent: YES });
  assert.equal(p.bar(), null);
  const menu = p.openMenu();
  p.tick();
  assert.equal(menu.children.length, 1, 'one row');
  assert.match(words(menu), /Home Assistant AIAccepted: Chat \(OpenAI\)/);
  menu.children[0].click();
  assert.match(words(p.sheet()), /You accepted on /);
  await p.press(p.sheet(), 'Withdraw consent');
  assert.deepEqual(p.posts.map(x => plain(x.body)), [{ action: 'withdraw' }]);
  assert.equal(p.sheet(), null);
  assert.match(words(p.bar()), /The Coach is off/);
  assert.match(words(menu), /Rejected: the Coach is off/, 'the menu, still open, says so too');
});

test('Details opens the sheet over the banner; Esc closes it unanswered and the banner is back', async () => {
  const p = await page();
  p.button(p.bar(), 'Details').focus();
  p.button(p.bar(), 'Details').click();
  assert.match(words(p.sheet()), /your plan, workouts, sets and body weight/);
  assert.equal(p.bar(), null);
  p.keys[0]({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(p.sheet(), null);
  assert.equal(p.posts.length, 0);
  assert.equal(doc.activeElement, p.button(p.bar(), 'Details'), 'and the focus with it');
  p.button(p.bar(), 'Details').click();
  await p.press(p.sheet(), 'Reject');
  assert.equal(p.posts[0].body.action, 'reject');
});

test('with a backup: the banner names both, and either answer is about both', async () => {
  const p = await page({ consent: { backup: BACKUP } });
  assert.match(words(p.bar()), /Chat \(OpenAI\), or to Spare \(Ollama\) when that gives no answer/);
  await p.press(p.bar(), 'Reject');
  await p.press(p.bar(), 'Accept');
  assert.deepEqual(p.posts.map(x => plain(x.body)), [
    { action: 'reject', backend_key: BACKEND.key, backup_key: BACKUP.key },
    { action: 'agree', backend_key: BACKEND.key, backup_key: BACKUP.key },
  ]);
});

test('a backup added later is asked about alone; a no keeps the first AI and is not asked again', async () => {
  const p = await page({ consent: { ...YES, backup: BACKUP } });
  assert.match(words(p.bar()), /Add a backup AI for the Coach\?/);
  await p.press(p.bar(), 'Reject');
  assert.deepEqual(plain(p.posts[0].body), { action: 'reject', backup_key: BACKUP.key });
  assert.equal(p.bar(), null);
  p.openMenu().children[0].click();
  assert.match(words(p.sheet()), /You rejected the backup, so only that one is asked/);
  assert.ok(p.button(p.sheet(), 'Withdraw consent'));
  await p.press(p.sheet(), 'Accept');
  assert.equal(p.posts[1].body.backup_key, BACKUP.key);
});

test('Home Assistant uses another AI: the banner says so and asks again', async () => {
  const p = await page({ consent: { record: { ...YES.record, backend_label: 'Old (Google)' } } });
  assert.match(words(p.bar()), /Home Assistant changed the Coach.s AI/);
  // It changes while the banner is shown: the answer is refused, and the new one is named.
  const moved = await page({ answer: [409, { backend: { key: 'ai_task.new|x', label: 'New (X)' } }] });
  await moved.press(moved.bar(), 'Accept');
  assert.match(words(moved.bar()), /New \(X\)[\s\S]*now uses another AI\. Read where it goes/);
  assert.equal(moved.button(moved.bar(), 'Accept').disabled, false);
});

test('an answer that does not arrive: the banner says so and can be pressed again', async () => {
  const p = await page();
  p.net.down = true;
  await p.press(p.bar(), 'Accept');
  assert.match(words(p.bar()), /could not be reached/);
  assert.equal(p.button(p.bar(), 'Accept').disabled, false);
});

test('no AI to ask about: the banner says what to do and has no Accept', async () => {
  const none = await page({ consent: { backend: null } });
  assert.match(words(none.bar()), /Set a preferred AI Task entity/);
  assert.equal(none.button(none.bar(), 'Accept'), null);
  const old = await page({ consent: { backend: null, outdated: true } });
  assert.match(words(old.bar()), /Restart Home Assistant/);
});

test('where it shows: every Coach screen, openGym\'s own address, and nowhere else', async () => {
  const intake = await page({ href: `${INGRESS}#/coach/intake`, header: false });
  assert.equal(intake.app.children[0], intake.bar(), 'no chat header there: the top of the page');
  const chat = await page({ header: false });
  assert.equal(chat.bar(), null, 'the header may still be on its way');
  for (let i = 0; i < 4; i++) chat.tick();
  assert.equal(chat.bar().parentNode, chat.app, 'another openGym without that header');
  assert.ok((await page({ href: 'http://localhost:8099/#/coach' })).bar(), 'direct access asks as well');
  assert.equal((await page({ href: `${INGRESS}#/home` })).bar(), null);
  assert.equal((await page({ coach: { enabled: true, provider: 'openai' } })).bar(), null);
});
