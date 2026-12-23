// The rest-timer bridge (web/ha-rest.js), run in a vm context with a stand-in page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../web/ha-rest.js', import.meta.url), 'utf8');

function page({ path = '/api/hassio_ingress/Zx9/', helper = true } = {}) {
  const calls = [];
  const clock = { now: 1_000_000 };
  let bar = null;
  let tick = () => {};
  const hass = {
    states: helper ? { 'timer.opengym_rest': {} } : {},
    callService: (domain, service, data) => calls.push([service, data.duration]),
  };
  const window = { parent: { document: { querySelector: () => ({ hass }) } } };
  vm.runInContext(SOURCE, vm.createContext({
    window, location: { pathname: path }, console, Promise,
    Date: { now: () => clock.now },
    document: { querySelector: () => bar },
    setInterval: fn => { tick = fn; },
  }));
  const show = (text, ...classes) => {
    bar = text && { classList: { contains: c => classes.includes(c) }, querySelector: () => ({ textContent: text }) };
    tick();
  };
  return { calls, show, pass: s => { clock.now += s * 1000; } };
}

test('a rest starts the timer once and counting down sends nothing more', () => {
  const p = page();
  p.show('1:30');
  p.pass(10);
  p.show('1:20');
  assert.deepEqual(p.calls, [['start', 90]]);
});

test('adding time restarts it; pause, resume and skip are mirrored', () => {
  const p = page();
  p.show('1:00');
  p.show('1:15');
  p.show('1:15', 'paused');
  p.show('1:30', 'paused');
  p.show('1:30');
  p.show(null);
  assert.deepEqual(p.calls, [['start', 60], ['start', 75], ['pause', undefined],
    ['start', 90], ['pause', undefined], ['start', 90], ['cancel', undefined]]);
});

test('a rest that runs out is left to finish in Home Assistant', () => {
  const p = page();
  p.show('0:20');
  p.pass(20);
  p.show('Ready', 'ready');
  assert.deepEqual(p.calls, [['start', 20]]);
});

test('no helper, or outside ingress: nothing is called', () => {
  for (const opts of [{ helper: false }, { path: '/' }]) {
    const p = page(opts);
    p.show('1:00');
    assert.deepEqual(p.calls, []);
  }
});
