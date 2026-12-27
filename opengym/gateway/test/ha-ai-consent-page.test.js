// The Coach consent sheet (web/ha-ai-consent.js), run in a vm context with a stand-in page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../web/ha-ai-consent.js', import.meta.url), 'utf8');
const INGRESS = 'https://ha.example:8123/api/hassio_ingress/Zx9_tok-1/';
const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));
const BACKEND = { key: 'ai_task.openai|openai_conversation', label: 'Chat (OpenAI)' };

function element(tag) {
  const listeners = {};
  return {
    tagName: tag.toUpperCase(), children: [], attrs: {}, hidden: false, textContent: '', disabled: false, parent: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k] ?? null; },
    appendChild(c) { this.children.push(c); c.parent = this; return c; },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; },
    addEventListener(type, fn) { listeners[type] = fn; },
    click() { listeners.click?.(); },
    focus() {},
  };
}
const words = el => [el.textContent, ...el.children.map(words)].join(' ');
const find = (el, pred) => (pred(el) ? el : el.children.map(c => find(c, pred)).find(Boolean) || null);

async function page({ href = `${INGRESS}#/coach`, coach = { enabled: true, provider: 'compatible' }, consent = { enabled: true, backend: BACKEND, consented: false, record: null }, failFetch = false } = {}) {
  const url = new URL(href);
  const location = { pathname: url.pathname, hash: url.hash };
  const body = element('body');
  const session = new Map();
  const posts = [];
  const document = {
    body, head: element('head'), activeElement: null, createElement: element,
    addEventListener() {}, removeEventListener() {}, contains: () => true,
  };
  const reply = json => ({ ok: true, status: 200, json: async () => json });
  const ctx = vm.createContext({
    window: { addEventListener() {} }, document, location, console, setTimeout, Date,
    setInterval() {},
    sessionStorage: { getItem: k => session.get(k) ?? null, setItem: (k, v) => session.set(k, v) },
    fetch: async (u, init = {}) => {
      if (failFetch) throw new Error('offline');
      if (u === 'api/config') return reply({ coach });
      if (init.method === 'POST') {
        posts.push({ url: u, body: JSON.parse(init.body), headers: init.headers });
        consent = { ...consent, consented: JSON.parse(init.body).action === 'agree' };
        return reply(consent);
      }
      return reply(consent);
    },
  });
  vm.runInContext(SOURCE, ctx);
  vm.runInContext(SOURCE, ctx); // twice, as a reloaded script would: one of everything
  await settle();
  const sheet = () => find(body, e => e.id === 'og-aic');
  const button = label => find(sheet(), e => e.tagName === 'BUTTON' && e.textContent === label);
  return { body, sheet, button, posts, session };
}

test('on openGym\'s own address too; with the Coach on another provider, nothing is shown', async () => {
  const direct = await page({ href: 'http://localhost:8099/#/coach' });
  assert.match(words(direct.sheet()), /Chat \(OpenAI\)/, 'direct access asks as well');
  const elsewhere = await page({ coach: { enabled: true, provider: 'openai' } });
  assert.equal(elsewhere.sheet(), null);
});

test('on the Coach screen without a yes: what goes where, and Agree sends only the shown backend', async () => {
  const p = await page();
  const shown = words(p.sheet());
  assert.match(shown, /training data/);
  assert.match(shown, /Chat \(OpenAI\)/);
  assert.match(shown, /may be a cloud service/);
  assert.equal(p.body.children.filter(e => e.id === 'og-aic').length, 1, 'one sheet, though loaded twice');
  p.button('Agree').click();
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(p.posts)), [{ url: 'og-ha/v1/coach-consent', body: { action: 'agree', backend_key: BACKEND.key }, headers: { 'Content-Type': 'application/json' } }]);
  assert.equal(p.sheet(), null);
});

test('Not now holds it back for this visit; agreed, the sheet offers Withdraw consent', async () => {
  const p = await page();
  p.button('Not now').click();
  assert.equal(p.sheet(), null);
  assert.equal(p.session.get('og_ai_consent_later'), '1');
  const agreed = await page({ consent: { enabled: true, backend: BACKEND, consented: true, record: { consented_at: '2026-12-01T10:00:00Z', backend_label: BACKEND.label } } });
  assert.equal(agreed.sheet(), null, 'nothing to ask');
  find(agreed.body, e => e.id === 'og-aic-chip').click();
  agreed.button('Withdraw consent').click();
  await settle();
  assert.deepEqual(agreed.posts.map(x => x.body), [{ action: 'withdraw' }]);
});

test('no backend: Agree cannot be pressed; a failing network breaks nothing', async () => {
  const p = await page({ consent: { enabled: true, backend: null, consented: false, record: null } });
  assert.equal(p.button('Agree').disabled, true);
  const off = await page({ failFetch: true });
  assert.equal(off.sheet(), null);
});

test('with a backup: the sheet names both, and Agree sends both', async () => {
  const backup = { key: 'ai_task.spare|ollama', label: 'Spare (Ollama)', consented: false };
  const p = await page({ consent: { enabled: true, backend: BACKEND, backup, consented: false, record: null } });
  assert.match(words(p.sheet()), /Chat \(OpenAI\)[\s\S]*backup: [\s\S]*Spare \(Ollama\)/);
  p.button('Agree').click();
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(p.posts[0].body)), { action: 'agree', backend_key: BACKEND.key, backup_key: backup.key });
});

test('a backup added later is asked about once per visit; Not now keeps the first AI', async () => {
  const backup = { key: 'ai_task.spare|ollama', label: 'Spare (Ollama)', consented: false };
  const consent = { enabled: true, backend: BACKEND, backup, consented: true, record: { consented_at: '2026-12-01T10:00:00Z', backend_label: BACKEND.label } };
  const p = await page({ consent });
  assert.match(words(p.sheet()), /Also use a backup AI/);
  assert.ok(p.button('Withdraw consent'), 'and withdrawing stays possible');
  p.button('Not now').click();
  assert.equal(p.sheet(), null);
  assert.equal(p.session.get('og_ai_consent_later'), '1');
  assert.equal(p.posts.length, 0);
  const done = await page({ consent: { ...consent, backup: { ...backup, consented: true } } });
  assert.equal(done.sheet(), null, 'nothing to ask');
});

test('an integration older than the add-on: the sheet says to restart Home Assistant', async () => {
  const p = await page({ consent: { enabled: true, backend: null, backup: null, outdated: true, consented: false, record: null } });
  assert.match(words(p.sheet()), /Restart Home Assistant/);
  assert.equal(p.button('Agree').disabled, true);
});
