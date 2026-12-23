// openGym inside Home Assistant: the AI Coach one tap away (docs/contract.md §6.4).
//
// In a workout the button sits in the exercise's own title row, beside its ⋯, so it covers
// nothing; only if that row cannot be found does it float like on the other screens.
//
// openGym reaches its Coach from a small button on Plan and, in a workout, from an exercise's ⋯
// menu. This script, loaded beside the app, adds a button above the tab bar: on the main screens
// and the routine editor it opens the Coach chat; during a workout it opens openGym's own "Ask the
// Coach" sheet for the exercise you are on, by tapping the app's own menu for you.
//
// It only reads the app (the page, /api/config, and the saved state in localStorage) and clicks
// what a person could click. Everything it looks for is upstream's markup, so every lookup has a
// way out: a missing element means the Coach chat, or no button, never an error in the app.
// Outside ingress it does nothing. Labels are English only.
(function () {
  'use strict';
  if (!/^\/api\/hassio_ingress\/[^/]+\//.test(location.pathname) || window.opengymCoach) return;
  window.opengymCoach = true;

  var STATE_KEY = 'gym_state_v1'; // frontend/src/store/useStore.js
  // The screens with the tab bar that get the button. The routine editor is /plan/r/<id>.
  var SCREENS = /^\/(home|plan|plan\/(r|prog)\/[^/]+|plan\/programmes|workout|stats|history|library|muscles)$/;
  var ICON_CHAT = '<path d="M4 5h16v11H9l-5 4z"/>';
  var ICON_SPARK = '<path d="M11 3l1.8 5.2L18 10l-5.2 1.8L11 17l-1.8-5.2L4 10l5.2-1.8zM18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9z"/>';

  // Bottom offsets follow upstream's index.css: the tab bar, the rest bar (body.resting), its
  // back-to-top button (body.totop-on) and the floating desktop tab bar (from 1000px).
  var CSS = [
    '#og-coach{position:fixed;z-index:46;display:flex;gap:8px;align-items:center;inset-inline-end:max(12px,calc(50vw - 408px));bottom:calc(92px + var(--sab,0px))}',
    '#og-coach[hidden]{display:none}',
    '#og-coach button{display:flex;align-items:center;justify-content:center;gap:6px;height:48px;min-width:48px;padding:0 16px;border:0;border-radius:24px;cursor:pointer;font:inherit;font-weight:600;font-size:var(--fs-subhead,15px);background:var(--acc,#30d158);color:var(--on-acc,#000);box-shadow:0 8px 22px -6px rgba(0,0,0,.6)}',
    '#og-coach .og-chat{padding:0;width:48px;background:var(--surface-raised,#2c2c2e);color:var(--acc-ink,#30d158)}',
    '#og-coach .og-chat[hidden]{display:none}',
    '#og-coach button:focus-visible{outline:2px solid var(--label,#fff);outline-offset:2px}',
    '#og-coach-row{display:inline-flex;flex:none;margin-inline-end:8px}',
    '#og-coach-row button{display:flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border:0;border-radius:22px;cursor:pointer;background:var(--surface-raised,#2c2c2e);color:var(--acc-ink,#30d158)}',
    '#og-coach-row svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linejoin:round}',
    '#og-coach svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linejoin:round}',
    'body.totop-on #og-coach{bottom:calc(132px + var(--sab,0px))}',
    'body.resting #og-coach{bottom:calc(172px + var(--sab,0px))}',
    'body.resting.totop-on #og-coach{bottom:calc(224px + var(--sab,0px))}',
    'body.no-tabbar #og-coach{bottom:calc(16px + var(--sab,0px))}',
    'body.no-tabbar.resting #og-coach{bottom:calc(100px + var(--sab,0px))}',
    // Room at the end of the page, so the last row scrolls out from under the button.
    'body.og-coach-on #app{padding-bottom:calc(152px + var(--sab,0px))}',
    'body.og-coach-on.totop-on #app{padding-bottom:calc(192px + var(--sab,0px))}',
    'body.og-coach-on.resting #app{padding-bottom:calc(232px + var(--sab,0px))}',
    'body.og-coach-on.resting.totop-on #app{padding-bottom:calc(284px + var(--sab,0px))}',
    'body.og-coach-on.no-tabbar #app{padding-bottom:calc(80px + var(--sab,0px))}',
    'body.og-coach-on.no-tabbar.resting #app{padding-bottom:calc(164px + var(--sab,0px))}',
    // Focus layout on a phone: its previous/next arrows sit in the bottom corners, so two round
    // buttons without the label, between the arrow and the page dots.
    '@media (max-width:599px){body.og-coach-focus #og-coach{inset-inline-end:64px}',
    'body.og-coach-focus #og-coach .og-main{padding:0;width:48px}body.og-coach-focus #og-coach .og-main span{display:none}}',
    '@media (min-width:1000px){',
    '#og-coach,body.resting #og-coach{inset-inline-end:max(16px,calc(50vw - 524px));bottom:calc(20px + var(--sab,0px))}',
    'body.totop-on #og-coach,body.resting.totop-on #og-coach{bottom:calc(72px + var(--sab,0px))}',
    'body.no-tabbar #og-coach{bottom:calc(16px + var(--sab,0px))}',
    'body.no-tabbar.resting #og-coach{bottom:calc(128px + var(--sab,0px))}',
    'body.og-coach-on #app,body.og-coach-on.totop-on #app{padding-bottom:calc(144px + var(--sab,0px))}',
    'body.og-coach-on.resting #app,body.og-coach-on.resting.totop-on #app{padding-bottom:calc(220px + var(--sab,0px))}',
    'body.og-coach-on.no-tabbar #app{padding-bottom:calc(80px + var(--sab,0px))}',
    'body.og-coach-on.no-tabbar.resting #app{padding-bottom:calc(196px + var(--sab,0px))}',
    '}',
  ].join('\n');

  var available = false; // what /api/config said last
  var asked = 0;         // when it was asked
  var busy = false;
  var raw = null;
  var saved = {};
  var box, main, chat, row;

  function state() {
    try {
      var now = localStorage.getItem(STATE_KEY);
      if (now !== raw) { saved = JSON.parse(now) || {}; raw = now; }
    } catch (e) { saved = {}; }
    return saved;
  }

  function route() { return location.hash.replace(/^#/, '').split('?')[0]; }

  // openGym's own test (frontend/src/lib/coach.js coachAvailable): the server names an enabled
  // Coach only to a signed-in session, and only with a provider connected.
  function askConfig(maxAge) {
    if (Date.now() - asked < maxAge) return;
    asked = Date.now();
    fetch('api/config', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (c) { if (c) { available = !!(c.coach && c.coach.enabled); update(); } })
      .catch(function () { /* offline: keep the last answer */ });
  }

  function activeWorkout(S) {
    var A = S.active;
    return A && !A.editingWorkoutId && Array.isArray(A.entries) ? A : null;
  }

  // 'workout', 'chat' or null (no button).
  function mode() {
    var S = state();
    var path = route();
    if (!available || (S.modules && S.modules.coach === false) || !SCREENS.test(path)) return null;
    // A phone keyboard is up: stay off the field being typed into.
    var el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName) && !/^(checkbox|radio|button|range)$/.test(el.type)
      && window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return null;
    if (path === '/workout' && S.active) {
      // The workout screen, not the editor of a saved workout, and past the sign-in screen.
      return activeWorkout(S) && document.querySelector('.whdr') ? 'workout' : null;
    }
    return document.querySelector('#tabbar') ? 'chat' : null;
  }

  function currentIndex(entries) {
    var A = activeWorkout(state());
    return A && Number.isInteger(A.cur) ? Math.min(Math.max(A.cur, 0), entries.length - 1) : 0;
  }

  // Put the workout button beside the current exercise's ⋯. False when there is no such row.
  function dock(m) {
    var more = null;
    if (m === 'workout') {
      var entries = activeWorkout(state()).entries;
      more = moreButton(currentIndex(entries), true);
    }
    if (!more || !more.parentNode) {
      if (row.parentNode) row.parentNode.removeChild(row);
      return false;
    }
    if (row.nextSibling !== more || row.parentNode !== more.parentNode) more.parentNode.insertBefore(row, more);
    return true;
  }

  function update() {
    if (!box) return;
    var m = mode();
    var docked = dock(m);
    box.hidden = !m || docked;
    chat.hidden = m !== 'workout';
    var label = m === 'workout' ? 'Ask the Coach about this exercise' : 'Chat with the Coach';
    if (main.getAttribute('aria-label') !== label) main.setAttribute('aria-label', label);
    document.body.classList.toggle('og-coach-on', !!m && !docked);
    document.body.classList.toggle('og-coach-focus', m === 'workout' && !!document.querySelector('.focus-view'));
  }

  // Poll for something the app renders after a tap; `done(null)` when it never shows.
  function waitFor(find, done, ms) {
    var until = Date.now() + (ms || 1500);
    (function again() {
      var found = null;
      try { found = find(); } catch (e) { /* treated as not there */ }
      if (found || Date.now() > until) done(found);
      else setTimeout(again, 50);
    })();
  }

  // Put a few words in the chat's box without sending them. React only sees a value set through
  // the element's own setter followed by an input event.
  function prefill(text) {
    waitFor(function () { return route() === '/coach' && document.querySelector('.chat .composer-in textarea'); }, function (area) {
      if (!area || area.value || area.disabled) return;
      try {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, text);
        area.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (e) { /* an empty box is fine */ }
    }, 4000);
  }

  function openChat() {
    var text = null;
    var m = /^\/plan\/r\/([^/]+)$/.exec(route());
    if (m) {
      var r = (state().routines || []).filter(function (x) { return x && x.id === decodeURIComponent(m[1]); })[0];
      if (r && r.name) text = 'About my routine \u201c' + r.name + '\u201d: ';
    }
    // The routine editor saves every change as it is made, so leaving it loses nothing.
    location.hash = '#/coach';
    if (text) prefill(text);
  }

  // Close whatever sheet we opened (the app closes its top sheet on Escape), then open the chat.
  function closeThenChat() {
    if (document.querySelector('#modal-root .sheet')) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    setTimeout(function () { busy = false; openChat(); }, 400);
  }

  function warmup(s) { return s.phase ? s.phase === 'warmup' : s.warmup === true; }
  function setsLeft(entry) {
    return !!entry && (entry.sets || []).some(function (s) { return !warmup(s) && !s.done; });
  }

  // The ⋯ button of the exercise at `i`, in whichever layout the workout is shown in.
  function moreButton(i, isCurrent) {
    var scopes = ['.ss-ex[data-exidx="' + i + '"]', 'section.wl-unit[data-exidx="' + i + '"]'];
    var icon = null;
    for (var s = 0; s < scopes.length && !icon; s++) {
      var found = document.querySelectorAll(scopes[s]);
      for (var k = 0; k < found.length && !icon; k++) {
        if (!found[k].closest('[inert]')) icon = found[k].querySelector('.exhd [data-icon="more"]');
      }
    }
    // Cards and Focus show the current exercise alone, with no index on it.
    if (!icon && isCurrent && !document.querySelector('.workout-list')) {
      var all = document.querySelectorAll('.focus-card-header [data-icon="more"], .exhd [data-icon="more"]');
      for (var j = 0; j < all.length && !icon; j++) if (!all[j].closest('[inert]')) icon = all[j];
    }
    return icon && icon.closest('button');
  }

  function menuItem(icon) {
    var el = document.querySelector('#modal-root .menu-item [data-icon="' + icon + '"]');
    var item = el && el.closest('.menu-item');
    return item && !item.classList.contains('disabled') ? item : null;
  }

  function askAboutExercise() {
    var S = state();
    var A = activeWorkout(S);
    var entries = (A && A.entries) || [];
    var cur = currentIndex(entries);
    // The exercise you are on, else the first one with sets left.
    var order = setsLeft(entries[cur]) ? [cur] : [];
    entries.forEach(function (e, i) { if (i !== cur && setsLeft(e)) order.push(i); });
    var button = null;
    // Without the data-sharing agreement the app offers no sheet; the chat asks for it.
    var agreed = !!(S.coach && S.coach.consent && S.coach.consent.agreedAt);
    for (var n = 0; agreed && n < order.length && !button; n++) button = moreButton(order[n], order[n] === cur);
    if (!button) return openChat();
    busy = true;
    button.click();
    waitFor(function () { return menuItem('sparkles') || menuItem('swap'); }, function () {
      var ask = menuItem('sparkles');
      if (ask) { busy = false; ask.click(); return; }
      // The Focus layout's menu has no "Ask the Coach"; its swap picker does.
      var swap = menuItem('swap');
      if (!swap) return closeThenChat();
      swap.click();
      waitFor(function () { return document.querySelector('#modal-root .picker-coach'); }, function (door) {
        if (!door) return closeThenChat();
        busy = false;
        door.click();
      }, 2500);
    });
  }

  function button(cls, icon, label) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + icon + '</svg>';
    if (label) b.appendChild(document.createElement('span')).textContent = label;
    return b;
  }

  function guard(fn) {
    return function () {
      if (busy) return;
      try { fn(); } catch (e) { busy = false; console.warn('openGym Coach button:', e); }
    };
  }

  function start() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    box = document.createElement('div');
    box.id = 'og-coach';
    box.hidden = true;
    chat = button('og-chat', ICON_CHAT);
    chat.setAttribute('aria-label', 'Chat with the Coach');
    chat.title = 'Chat with the Coach';
    main = button('og-main', ICON_SPARK, 'Coach');
    main.addEventListener('click', guard(function () { if (mode() === 'workout') askAboutExercise(); else openChat(); }));
    chat.addEventListener('click', guard(openChat));
    row = document.createElement('span');
    row.id = 'og-coach-row';
    var inline = button('og-inline', ICON_SPARK);
    inline.setAttribute('aria-label', 'Ask the Coach about this exercise');
    inline.title = 'Ask the Coach';
    inline.addEventListener('click', guard(askAboutExercise));
    row.appendChild(inline);
    box.appendChild(chat);
    box.appendChild(main);
    document.body.appendChild(box);
    askConfig(0);
    // A new screen is a good moment to notice the Coach was switched on or off.
    window.addEventListener('hashchange', function () { askConfig(10000); });
    // The app has no event for "rendered": look twice a second. Cheap (a few selectors).
    setInterval(function () {
      // Until the Coach shows up (first open, still signing in) ask more often.
      askConfig(available ? 60000 : 5000);
      try { update(); } catch (e) { /* stay as we are */ }
    }, 500);
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
