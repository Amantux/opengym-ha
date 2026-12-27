// openGym's rest countdown, mirrored to a Home Assistant timer (docs/contract.md §6.5).
//
// Make a Timer helper with the entity id timer.opengym_rest and each rest starts, pauses and
// cancels it. Home Assistant then counts down by itself, so automations get `timer.finished`
// even when the phone is locked and this page is asleep. Without the helper nothing happens.
//
// Ingress is served from Home Assistant's own origin, so the page uses the session the person is
// already signed in with: no token, no gateway route. It only ever calls timer.* on that one
// entity. It reads the rest bar openGym draws; if upstream changes it, the timer just stays idle.
//
// Phones put this page to sleep and drop its connection. On waking, the bar shows the old time
// until openGym redraws it, and a call made on the dead connection is lost. So the page settles
// first, and a call that failed is made again with the time left by then.
(function () {
  'use strict';
  if (!/^\/api\/hassio_ingress\/[^/]+\//.test(location.pathname) || window.opengymRest) return;
  window.opengymRest = true;

  var TIMER = 'timer.opengym_rest';
  var ASLEEP = 2000; // no tick for this long: the page was asleep
  var SETTLE = 1000; // after waking, time for openGym to redraw the bar
  var RETRY = 2000; // after a failed call; doubles up to RETRY_MAX
  var RETRY_MAX = 30000;

  var sent = null; // { paused, left, end }: what the HA timer was last told
  var ticked = Date.now();
  var quietUntil = 0; // nothing is sent before this
  var wait = RETRY;

  function hass() {
    try {
      var app = window.parent.document.querySelector('home-assistant');
      var ha = app && app.hass;
      return ha && ha.connected !== false && ha.states[TIMER] ? ha : null;
    } catch (e) { return null; }
  }

  // The bar as { paused, left }, or null when no rest is counting.
  function rest() {
    var bar = document.querySelector('#timer.rest');
    if (!bar || bar.classList.contains('ready') || bar.classList.contains('switch')) return null;
    var clock = bar.querySelector('.tclock .t');
    var m = clock && /^(\d+):(\d\d)$/.exec(clock.textContent.trim());
    var left = m ? Number(m[1]) * 60 + Number(m[2]) : 0;
    return left > 0 ? { paused: bar.classList.contains('paused'), left: left } : null;
  }

  // `false`: no pop-up from Home Assistant when it fails; `failed` puts it right instead.
  function call(ha, service, data, failed) {
    var all = { entity_id: TIMER };
    for (var k in data) all[k] = data[k];
    Promise.resolve(ha.callService('timer', service, all, undefined, false)).then(
      function () { wait = RETRY; },
      function (e) {
        console.warn('openGym rest timer:', e);
        if (!failed()) return;
        quietUntil = Date.now() + wait;
        wait = Math.min(wait * 2, RETRY_MAX);
      }
    );
  }

  function update() {
    var now = Date.now();
    if (now - ticked > ASLEEP) quietUntil = Math.max(quietUntil, now + SETTLE);
    ticked = now;
    if (now < quietUntil) return;
    var ha = hass();
    if (!ha) return;
    var r = rest();
    var was = sent;
    if (!r) {
      sent = null;
      // Skipped or dismissed early. A rest that ran out is left for HA to finish itself.
      if (was && (was.paused || was.end - now > 2000)) {
        call(ha, 'cancel', {}, function () {
          if (sent || rest()) return false; // the next rest's start replaces it anyway
          sent = was;
          return true;
        });
      }
      return;
    }
    var end = now + r.left * 1000;
    if (was && was.paused === r.paused
      && (r.paused ? was.left === r.left : Math.abs(end - was.end) <= 2500)) return;
    var told = sent = { paused: r.paused, left: r.left, end: end };
    var failed = function () {
      if (sent !== told) return false; // something newer was sent since
      sent = null;
      return true;
    };
    // Changed while paused (±15 s): HA only takes a new length by starting again.
    if (!r.paused || !was || was.paused) call(ha, 'start', { duration: r.left }, failed);
    if (r.paused) call(ha, 'pause', {}, failed);
  }

  setInterval(function () {
    try { update(); } catch (e) { /* stay as we are */ }
  }, 500);
})();
