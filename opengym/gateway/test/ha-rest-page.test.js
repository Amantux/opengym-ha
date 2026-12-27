// The rest-timer bridge (web/ha-rest.js), run in a vm context with a stand-in page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../web/ha-rest.js', import.meta.url), 'utf8');
const LOST = { type: 'result', success: false, error: { code: 3, message: 'Connection lost' } };

function page({ path = '/api/hassio_ingress/Zx9/', helper = true } = {}) {
  const calls = [];
  const args = [];
  const clock = { now: 1_000_000 };
  let bar = null;
  let tick = () => {};
  let answer = () => undefined;
  const hass = {
    connected: true,
    states: helper ? { 'timer.opengym_rest': {} } : {},
    callService: (...a) => {
      args.push(a);
      calls.push([a[1], a[2].duration]);
      return answer();
    },
  };
  const window = { parent: { document: { querySelector: () => ({ hass }) } } };
  vm.runInContext(SOURCE, vm.createContext({
    window, location: { pathname: path }, console: { warn: () => {} }, Promise, Math,
    Date: { now: () => clock.now },
    document: { querySelector: () => bar },
    setInterval: fn => { tick = fn; },
  }));
  const text = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  const draw = (t, ...classes) => {
    bar = t && { classList: { contains: c => classes.includes(c) }, querySelector: () => ({ textContent: t }) };
  };
  // Half a second at a time, as the page's own interval; rejected calls settle in between.
  const step = async () => { clock.now += 500; tick(); await new Promise(r => setImmediate(r)); };
  return {
    calls, args, hass, draw, step,
    show: async (t, ...classes) => { draw(t, ...classes); await step(); },
    /** The bar counts down from `from` for `seconds`, redrawn as openGym does. */
    count: async (from, seconds) => {
      for (let i = 0; i < seconds * 2; i++) {
        draw(from - i / 2 > 0 ? text(Math.ceil(from - i / 2)) : '+0:01', ...(from - i / 2 > 0 ? [] : ['ready']));
        await step();
      }
    },
    /** The phone sleeps: time passes, nothing runs, the bar keeps its old text. */
    sleep: s => { clock.now += s * 1000; },
    lose: () => { answer = () => Promise.reject(LOST); },
    heal: () => { answer = () => undefined; },
  };
}

test('a rest starts the timer once and counting down sends nothing more', async () => {
  const p = page();
  await p.count(90, 80);
  assert.deepEqual(p.calls, [['start', 90]]);
});

test('adding time restarts it; pause, resume and skip are mirrored', async () => {
  const p = page();
  await p.show('1:00');
  await p.show('1:15');
  await p.show('1:15', 'paused');
  await p.show('1:30', 'paused');
  await p.show('1:30');
  await p.show(null);
  assert.deepEqual(p.calls, [['start', 60], ['start', 75], ['pause', undefined],
    ['start', 90], ['pause', undefined], ['start', 90], ['cancel', undefined]]);
});

test('a rest that runs out is left to finish in Home Assistant', async () => {
  const p = page();
  await p.count(20, 25);
  assert.deepEqual(p.calls, [['start', 20]]);
});

test('waking during a rest does not send the old time still on screen', async () => {
  const p = page();
  await p.count(90, 10);
  p.sleep(17);
  await p.step(); // the bar still says 1:20
  await p.count(62, 20);
  assert.deepEqual(p.calls, [['start', 90]]);
});

test('waking after the rest is over starts nothing', async () => {
  const p = page();
  await p.count(90, 10);
  p.sleep(135);
  await p.step();
  await p.show('+0:55', 'ready');
  await p.show('+0:56', 'ready');
  await p.show('+0:57', 'ready');
  await p.show('+0:58', 'ready');
  assert.deepEqual(p.calls, [['start', 90]]);
});

test('a change made while asleep is sent once the page has settled', async () => {
  const p = page();
  await p.count(90, 10);
  p.sleep(17);
  await p.count(120, 10);
  assert.deepEqual(p.calls.map(c => c[0]), ['start', 'start']);
  assert.ok(Math.abs(p.calls[1][1] - 119) <= 1);
});

test('a start that was lost is sent again with the time left', async () => {
  const p = page();
  p.lose();
  await p.count(90, 1);
  assert.deepEqual(p.calls, [['start', 90]]);
  p.heal();
  await p.count(89, 30);
  assert.equal(p.calls.length, 2);
  assert.equal(p.calls[1][0], 'start');
  assert.ok(p.calls[1][1] >= 86 && p.calls[1][1] <= 88, `left ${p.calls[1][1]}`);
});

test('a lost start of a paused rest is sent again, paused', async () => {
  const p = page();
  p.lose();
  await p.show('1:00', 'paused');
  p.heal();
  for (let i = 0; i < 10; i++) await p.show('1:00', 'paused');
  assert.deepEqual(p.calls, [['start', 60], ['pause', undefined], ['start', 60], ['pause', undefined]]);
});

test('a lost cancel is sent again, so a skipped rest does not end later', async () => {
  const p = page();
  await p.count(90, 5);
  p.lose();
  await p.show(null);
  p.heal();
  for (let i = 0; i < 10; i++) await p.show(null);
  assert.deepEqual(p.calls.map(c => c[0]), ['start', 'cancel', 'cancel']);
});

test('retries back off, and stop when the rest is over', async () => {
  const p = page();
  p.lose();
  await p.count(90, 120);
  const n = p.calls.length;
  assert.ok(n >= 4 && n <= 8, `${n} calls`);
  await p.count(0, 60);
  assert.equal(p.calls.length, n);
});

test('while Home Assistant is disconnected nothing is sent; the rest follows after', async () => {
  const p = page();
  p.hass.connected = false;
  await p.count(90, 10);
  assert.deepEqual(p.calls, []);
  p.hass.connected = true;
  await p.count(80, 10);
  assert.deepEqual(p.calls, [['start', 80]]);
});

test('Home Assistant is told not to pop up an error', async () => {
  const p = page();
  await p.show('1:00');
  await p.show(null);
  assert.equal(p.args.length, 2);
  for (const a of p.args) {
    assert.equal(a[0], 'timer');
    assert.equal(a[2].entity_id, 'timer.opengym_rest');
    assert.equal(a[4], false);
  }
});

test('no helper, or outside ingress: nothing is called', async () => {
  for (const opts of [{ helper: false }, { path: '/' }]) {
    const p = page(opts);
    await p.show('1:00');
    assert.deepEqual(p.calls, []);
  }
});
