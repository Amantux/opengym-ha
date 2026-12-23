// openGym's rest countdown, mirrored to a Home Assistant timer (docs/contract.md §6.5).
//
// Make a Timer helper with the entity id timer.opengym_rest and each rest starts, pauses and
// cancels it. Home Assistant then counts down by itself, so automations get `timer.finished`
// even when the phone is locked and this page is asleep. Without the helper nothing happens.
//
// Ingress is served from Home Assistant's own origin, so the page uses the session the person is
// already signed in with: no token, no gateway route. It only ever calls timer.* on that one
// entity. It reads the rest bar openGym draws; if upstream changes it, the timer just stays idle.
(function () {
  'use strict';
  if (!/^\/api\/hassio_ingress\/[^/]+\//.test(location.pathname) || window.opengymRest) return;
  window.opengymRest = true;

  var TIMER = 'timer.opengym_rest';
  var sent = null; // { paused, left, end }: what the HA timer was last told

  function hass() {
    try {
      var app = window.parent.document.querySelector('home-assistant');
      return app && app.hass && app.hass.states[TIMER] ? app.hass : null;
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

  function call(ha, service, data) {
    var all = { entity_id: TIMER };
    for (var k in data) all[k] = data[k];
    Promise.resolve(ha.callService('timer', service, all))
      .catch(function (e) { console.warn('openGym rest timer:', e); });
  }

  function update() {
    var ha = hass();
    if (!ha) return;
    var now = Date.now();
    var r = rest();
    if (!r) {
      // Skipped or dismissed early. A rest that ran out is left for HA to finish itself.
      if (sent && (sent.paused || sent.end - now > 2000)) call(ha, 'cancel');
      sent = null;
      return;
    }
    var end = now + r.left * 1000;
    if (r.paused) {
      if (sent && sent.paused && sent.left === r.left) return;
      // Changed while paused (±15 s): HA only takes a new length by starting again.
      if (!sent || sent.paused) call(ha, 'start', { duration: r.left });
      call(ha, 'pause');
    } else {
      if (sent && !sent.paused && Math.abs(end - sent.end) <= 2500) return;
      call(ha, 'start', { duration: r.left });
    }
    sent = { paused: r.paused, left: r.left, end: end };
  }

  setInterval(function () {
    try { update(); } catch (e) { /* stay as we are */ }
  }, 500);
})();
