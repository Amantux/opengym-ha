// openGym inside Home Assistant: asking before the Coach sends anything to Home Assistant's AI
// (docs/contract.md §6.3).
//
// With coach_uses_home_assistant openGym sees its Coach as a model on 127.0.0.1, a local one, so
// its own "ask before it goes" sheet never shows. But the AI that answers is Home Assistant's AI
// Task entity, which may be a cloud service. The add-on's gateway therefore keeps its own yes per
// profile and refuses Coach requests without one; this script is where a person gives it, or takes
// it back. The gateway acts for the Home Assistant user ingress names or, on openGym's own address
// with direct access, for the signed-in openGym session; never for an id sent from here.
//
// The question is a banner in the Coach chat's header, so it takes its own room and stays in view
// while the chat scrolls: Accept, Reject, and Details (a sheet with everything that is sent).
//   not answered   the banner, until it is
//   accepted       a short thank-you, then nothing
//   rejected       a smaller banner that says the Coach is off, with Accept
//   a new backup   the banner again, about the backup only; a no leaves the first AI on
// The answers are kept by the gateway, so they hold on every device. Afterwards "Home Assistant
// AI" in the chat's ⋯ menu opens the sheet, to change the answer. On the Coach's other screens
// (the first questions), which have no such header, the banner is at the top of the page.
// It works the same from the sidebar and on openGym's own address (its requests are relative); if
// anything here fails the app goes on as if this script were not there. Labels are English only.
(function () {
  'use strict';
  if (window.opengymAiConsent) return;
  window.opengymAiConsent = true;

  var ROUTE = 'og-ha/v1/coach-consent';
  var THANKS_MS = 6000;
  // The app's own chevron and a house with a spark in it: the AI that Home Assistant runs.
  var CHEVRON = '<path d="m9.6 5.6 6.6 6.4-6.6 6.4"></path>';
  var HOUSE = '<path d="M4 11 12 4.5 20 11v8.5H4z"></path><path d="m12 9.8 1.1 2.9 2.9 1.1-2.9 1.1-1.1 2.9-1.1-2.9L8 13.8l2.9-1.1Z"></path>';

  // Colours and type come from openGym's own theme variables, like ha-coach.js.
  var CSS = [
    // Above the app's own sheets (#modal-root, 100): the ⋯ menu stays open under this one.
    '#og-aic-scrim{position:fixed;inset:0;z-index:110;background:rgba(0,0,0,.5)}',
    '#og-aic{position:fixed;z-index:111;bottom:0;inset-inline:max(0px,calc(50vw - 408px));max-height:85vh;overflow-y:auto;box-sizing:border-box;padding:20px 20px calc(20px + var(--sab,0px));border-radius:16px 16px 0 0;background:var(--surface-raised,#2c2c2e);color:var(--label,#fff);font:inherit;font-size:var(--fs-body,16px);line-height:1.45;box-shadow:0 -8px 28px -8px rgba(0,0,0,.6);overflow-wrap:anywhere}',
    '#og-aic h2{margin:0 0 12px;font-size:var(--fs-title3,20px);font-weight:700}',
    '#og-aic p{margin:0 0 12px}',
    '#og-aic .og-aic-where{font-weight:600}',
    '#og-aic .og-aic-muted{color:var(--label-2,rgba(235,235,245,.6));font-size:var(--fs-subhead,15px)}',
    '#og-aic .og-aic-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}',
    '#og-aic button{flex:1 1 140px;min-height:48px;padding:0 16px;border:0;border-radius:24px;cursor:pointer;font:inherit;font-weight:600;font-size:var(--fs-subhead,15px);background:var(--fill,rgba(120,120,128,.24));color:var(--label,#fff)}',
    '#og-aic button.og-aic-main{background:var(--acc,#30d158);color:var(--on-acc,#000)}',
    '#og-aic button:disabled{opacity:.5;cursor:default}',
    '#og-aic button:focus-visible,#og-aic-bar button:focus-visible{outline:2px solid var(--label,#fff);outline-offset:2px}',
    // A second line of the header, which is a flex row that stays at the top.
    '.chat .chat-hdr{flex-wrap:wrap}',
    '#og-aic-bar{flex:0 0 100%;box-sizing:border-box;min-width:0;padding:12px 14px;border-radius:14px;background:var(--surface,#2c2c2e);color:var(--label,#fff);font-size:var(--fs-subhead,15px);line-height:1.4;overflow-wrap:anywhere}',
    '#app>#og-aic-bar{margin-bottom:12px}',
    '#og-aic-bar p{margin:0}',
    '#og-aic-bar .og-aic-head{font-weight:700;margin-bottom:2px}',
    '#og-aic-bar .og-aic-body{color:var(--label-2,rgba(235,235,245,.6));font-size:var(--fs-footnote,13px)}',
    '#og-aic-bar .og-aic-where{color:var(--label,#fff);font-weight:600}',
    '#og-aic-bar .og-aic-note{margin-top:6px;font-size:var(--fs-footnote,13px);color:var(--red,#ff453a)}',
    '#og-aic-bar .og-aic-note:empty{display:none}',
    '#og-aic-bar .og-aic-acts{display:flex;align-items:center;gap:8px;margin-top:10px}',
    '#og-aic-bar button{min-height:44px;padding:0 18px;border:0;border-radius:22px;cursor:pointer;font:inherit;font-weight:600;background:var(--fill,rgba(120,120,128,.24));color:var(--label,#fff)}',
    '#og-aic-bar button.og-aic-main{background:var(--acc,#30d158);color:var(--on-acc,#000)}',
    '#og-aic-bar button.og-aic-more{margin-inline-end:auto;padding:0 8px;margin-inline-start:-8px;background:transparent;color:var(--acc-ink,#30d158)}',
    '#og-aic-bar button:disabled{opacity:.5;cursor:default}',
    '@media (prefers-reduced-motion:no-preference){#og-aic{animation:og-aic-in .2s ease-out}@keyframes og-aic-in{from{transform:translateY(24px);opacity:0}}}',
  ].join('\n');

  var view = null;       // what the gateway said last
  var coachHere = false; // openGym's Coach is on, through Home Assistant
  var open = null;       // the sheet, while it is shown
  var bar = null;        // the banner, while it is shown
  var barKey = '';       // what it says, so it is only built again when that changes
  var thanks = 0;        // until when the banner says the yes was saved
  var headless = 0;      // looks in a row at the chat screen without its header
  var lastRoute = '';

  function route() { return location.hash.replace(/^#/, '').split('?')[0]; }
  function onCoach() { return /^\/coach(\/|$)/.test(route()); }
  function getJson(url, init) {
    return fetch(url, init).then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, status: r.status, json: j }; }); });
  }

  function refresh() {
    // openGym names its provider only to a signed-in session (frontend/src/lib/coach.js).
    return getJson('api/config', { credentials: 'same-origin' }).then(function (c) {
      var coach = c.ok && c.json && c.json.coach;
      coachHere = !!(coach && coach.enabled && coach.provider === 'compatible');
      if (!coachHere) { view = null; return; }
      return getJson(ROUTE, { credentials: 'same-origin' }).then(function (r) {
        view = r.ok && r.json && r.json.enabled ? r.json : null;
      });
    }).catch(function () { /* offline: keep what we had */ }).then(update);
  }

  // What the banner is about: 'none' (nothing to ask), 'ask', 'backup' (a yes to the first AI, no
  // answer yet for the backup), 'off' (rejected), 'nobody' (no AI to ask about), 'thanks'.
  function stage() {
    if (!view) return 'none';
    if (view.consented) {
      if (view.backup && !view.backup.consented && !view.backup.rejected) return 'backup';
      return Date.now() < thanks ? 'thanks' : 'none';
    }
    if (!view.backend) return 'nobody';
    return view.rejected ? 'off' : 'ask';
  }

  // Where the banner goes: the chat's header, or the top of the Coach's other screens. A chat
  // without that header (another openGym) gets it at the top of the page after two seconds.
  function place() {
    if (!onCoach()) return null;
    var hdr = document.querySelector('.chat .chat-hdr');
    if (hdr) { headless = 0; return hdr; }
    if (route() === '/coach' && ++headless < 4) return null;
    return document.getElementById('app');
  }

  function update() {
    var now = stage();
    var at = now === 'none' || open ? null : place();
    if (!at) { drop(); return; }
    var key = now + JSON.stringify([view.backend, view.backup]);
    if (!bar || barKey !== key) { drop(); bar = banner(now); barKey = key; }
    if (bar.parentNode !== at) {
      if (at.id === 'app' && at.firstChild) at.insertBefore(bar, at.firstChild); else at.appendChild(bar);
    }
  }

  function drop() { if (bar && bar.parentNode) bar.parentNode.removeChild(bar); bar = null; }

  // "Home Assistant AI" in the chat's ⋯ menu, once there is an answer to change.
  function menuRow() {
    var menu = view && onCoach() ? document.querySelector('.chat-menu .sect-b') : null;
    if (!menu) return;
    var said = view.consented ? 'Accepted: ' + view.backend.label : view.rejected ? 'Rejected: the Coach is off' : 'Not answered yet';
    var row = document.getElementById('og-aic-row');
    if (row) { // the answer may have changed since the menu opened
      if (row.children[1].children[1].textContent !== said) row.children[1].children[1].textContent = said;
      return;
    }
    row = document.createElement('button');
    row.id = 'og-aic-row';
    row.type = 'button';
    row.className = 'lrow tap';
    var icon = document.createElement('span');
    icon.className = 'lrow-i';
    icon.setAttribute('style', '--tint: var(--acc);');
    icon.innerHTML = svg('icn', HOUSE);
    var words = text('span', 'lrow-m', '');
    words.appendChild(text('span', 'lrow-t', 'Home Assistant AI'));
    words.appendChild(text('span', 'lrow-s', said));
    var go = document.createElement('span');
    go.innerHTML = svg('icn lrow-c', CHEVRON);
    row.appendChild(icon);
    row.appendChild(words);
    row.appendChild(go.firstChild || go);
    row.addEventListener('click', function () { try { showSheet(); } catch (e) { console.warn('openGym Coach consent:', e); } });
    menu.appendChild(row);
  }

  function look() { try { update(); menuRow(); } catch (e) { /* stay as we are */ } }

  function svg(cls, paths) { return '<svg class="' + cls + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + paths + '</svg>'; }

  function text(tag, cls, words) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    el.textContent = words;
    return el;
  }

  function when(iso) {
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  }

  // The banner for `now` (stage()).
  function banner(now) {
    var el = document.createElement('div');
    el.id = 'og-aic-bar';
    el.setAttribute('role', now === 'thanks' ? 'status' : 'region');
    if (now !== 'thanks') el.setAttribute('aria-label', 'Home Assistant AI');
    var backend = view.backend, backup = view.backup;
    var body = text('p', 'og-aic-body', '');
    var say = function (words, strong) { body.appendChild(text('span', strong ? 'og-aic-where' : '', words)); };
    var head = {
      // A yes to another AI: Home Assistant has changed which one answers.
      ask: view.record ? 'Home Assistant changed the Coach\u2019s AI' : 'Let the Coach use Home Assistant\u2019s AI?',
      backup: 'Add a backup AI for the Coach?',
      off: 'The Coach is off',
      nobody: 'The Coach has no AI yet',
      thanks: 'Accepted',
    }[now];
    if (now === 'ask' || now === 'off') {
      say(now === 'off' ? 'You rejected Home Assistant\u2019s AI, so nothing is sent and the Coach can\u2019t answer. Accept to send your training data to ' : 'It sends your training data to ');
      say(backend.label, true);
      if (backup) { say(', or to '); say(backup.label, true); say(' when that gives no answer'); }
      say(backup ? '. These may be cloud services.' : '. This may be a cloud service.');
    } else if (now === 'backup') {
      say('When ' + backend.label + ' gives no answer, your training data would go to ');
      say(backup.label, true);
      say('. This may be a cloud service.');
    } else if (now === 'nobody') {
      say(view.outdated ? 'Restart Home Assistant to finish the update, then come back.' : 'Set a preferred AI Task entity in Home Assistant, then come back.');
    } else {
      say('The Coach now uses Home Assistant\u2019s AI. Change it any time in the \u22ef menu.');
    }
    el.appendChild(text('p', 'og-aic-head', head));
    el.appendChild(body);
    var note = text('p', 'og-aic-note', '');
    note.setAttribute('role', 'status');
    el.appendChild(note);
    if (now === 'thanks') return el;
    var acts = document.createElement('div');
    acts.className = 'og-aic-acts';
    var all = [];
    var add = function (label, cls, fn) {
      var b = text('button', cls, label);
      b.type = 'button';
      b.addEventListener('click', function () { try { fn(); } catch (e) { console.warn('openGym Coach consent:', e); } });
      acts.appendChild(b);
      all.push(b);
    };
    var answer = function (action) { return function () { note.textContent = ''; post(action, all, note); }; };
    add('Details', 'og-aic-more', function () { showSheet(); });
    if (now === 'ask' || now === 'backup') add('Reject', '', answer('reject'));
    if (now !== 'nobody') add('Accept', 'og-aic-main', answer('agree'));
    el.appendChild(acts);
    return el;
  }

  function close() {
    if (!open) return;
    document.removeEventListener('keydown', open.keys, true);
    open.scrim.remove();
    open.sheet.remove();
    var back = open.back;
    open = null;
    update();
    // Opened from the banner, which was put away meanwhile: its Details button again.
    if (back && !document.contains(back) && bar) back = bar.children[3] && bar.children[3].children[0];
    if (back && back.focus && document.contains(back)) back.focus();
  }

  // Sends one answer, about exactly what was shown. `buttons` wait for it; `note` says what went
  // wrong. A no while the first AI is accepted is about the backup alone.
  function post(action, buttons, note) {
    buttons.forEach(function (b) { b.disabled = true; });
    var body = { action: action };
    if (action !== 'withdraw') {
      if (action === 'agree' || !view.consented) body.backend_key = view.backend.key;
      if (view.backup) body.backup_key = view.backup.key;
    }
    var failed = function (words) { buttons.forEach(function (b) { b.disabled = false; }); note.textContent = words; };
    return getJson(ROUTE, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) {
        if (r.json && typeof r.json.consented === 'boolean') view = r.json;
        if (r.ok) {
          if (action === 'agree') { thanks = Date.now() + THANKS_MS; setTimeout(look, THANKS_MS + 50); }
          close();
          look();
          return;
        }
        // 409: Home Assistant moved to another AI while this was shown: show that one instead.
        var words = r.status === 409 ? 'Home Assistant now uses another AI. Read where it goes, then decide.' : 'That did not work. Try again in a moment.';
        if (open) { close(); showSheet(words); return; }
        failed(words);
        look();
        if (bar) bar.children[2].textContent = words;
      })
      .catch(function () { failed('openGym could not be reached. Try again in a moment.'); });
  }

  function showSheet(notice) {
    if (open || !view) return;
    var backend = view.backend;
    var backup = view.backup;
    var askBackup = !!(view.consented && backup && !backup.consented); // a yes to the first AI, not to the backup
    var scrim = document.createElement('div');
    scrim.id = 'og-aic-scrim';
    var sheet = document.createElement('div');
    sheet.id = 'og-aic';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-labelledby', 'og-aic-title');
    var title = text('h2', '', askBackup ? 'Add a backup AI for the Coach?' : view.consented ? 'The Coach uses Home Assistant\u2019s AI' : 'Send your training to Home Assistant\u2019s AI?');
    title.id = 'og-aic-title';
    sheet.appendChild(title);
    sheet.appendChild(text('p', '', 'The Coach answers through Home Assistant. Each time you use it, openGym sends your training data (your plan, workouts, sets and body weight) and anything you chose to share with the Coach, including any Home Assistant readings picked for you.'));
    if (backend) {
      var where = text('p', '', 'It goes to: ');
      where.appendChild(text('span', 'og-aic-where', backend.label));
      sheet.appendChild(where);
      if (backup) {
        var spare = text('p', '', 'If that one gives no answer, it goes to the backup: ');
        spare.appendChild(text('span', 'og-aic-where', backup.label));
        sheet.appendChild(spare);
      }
      sheet.appendChild(text('p', 'og-aic-muted', 'This may be a cloud service. Home Assistant decides which AI answers, under Settings, System, AI tasks.'));
    } else if (view.outdated) {
      sheet.appendChild(text('p', 'og-aic-muted', 'Home Assistant is still running an older openGym integration than this add-on. Restart Home Assistant (Settings, System), then come back.'));
    } else {
      sheet.appendChild(text('p', 'og-aic-muted', 'Home Assistant has not said which AI would answer. Set a preferred AI Task entity under Settings, System, AI tasks, then come back.'));
    }
    if (askBackup) {
      sheet.appendChild(text('p', 'og-aic-muted', 'You accepted ' + backend.label + '. ' + (backup.rejected ? 'You rejected the backup, so only that one is asked.' : 'Until you accept the backup too, only that one is asked.')));
    } else if (view.consented && view.record) {
      sheet.appendChild(text('p', 'og-aic-muted', 'You accepted on ' + when(view.record.consented_at) + '. Withdraw and the Coach stops sending anything until you accept again.'));
    } else if (view.rejected) {
      sheet.appendChild(text('p', 'og-aic-muted', 'You rejected this, so nothing is sent and the Coach cannot answer.'));
    } else if (view.record) {
      sheet.appendChild(text('p', 'og-aic-muted', 'You accepted earlier for ' + view.record.backend_label + '. Home Assistant now uses another AI, so you are asked again.'));
    }
    var note = text('p', 'og-aic-muted', notice || '');
    note.setAttribute('role', 'status');
    sheet.appendChild(note);
    var row = document.createElement('div');
    row.className = 'og-aic-row';
    var buttons = [];
    function add(label, cls, fn) {
      var b = text('button', cls, label);
      b.type = 'button';
      b.addEventListener('click', function () { try { fn(b); } catch (e) { console.warn('openGym Coach consent:', e); } });
      row.appendChild(b);
      buttons.push(b);
      return b;
    }
    var answer = function (action) { return function () { note.textContent = ''; post(action, buttons, note); }; };
    if (view.consented) add('Withdraw consent', '', answer('withdraw'));
    if (view.consented && !askBackup) {
      add('Close', 'og-aic-main', function () { close(); });
    } else {
      if (askBackup ? backup.rejected : view.rejected || !backend) add('Close', '', function () { close(); });
      else add('Reject', '', answer('reject'));
      add('Accept', 'og-aic-main', answer('agree')).disabled = !backend;
    }
    sheet.appendChild(row);

    // Esc closes it, unanswered; Tab stays inside the sheet.
    var keys = function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key !== 'Tab') return;
      var live = buttons.filter(function (b) { return !b.disabled; });
      if (!live.length) { e.preventDefault(); return; }
      var first = live[0], last = live[live.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (live.indexOf(document.activeElement) < 0) { e.preventDefault(); first.focus(); }
    };
    scrim.addEventListener('click', function () { close(); });
    open = { scrim: scrim, sheet: sheet, keys: keys, note: note, back: document.activeElement };
    document.addEventListener('keydown', keys, true);
    drop();
    document.body.appendChild(scrim);
    document.body.appendChild(sheet);
    var focus = buttons.filter(function (b) { return !b.disabled; })[0];
    if (focus) focus.focus();
  }

  function start() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    refresh();
    // The app has no event for "rendered": look twice a second, like ha-coach-memory.js, and
    // right after a tap, so the menu has its row as it opens.
    setInterval(look, 500);
    document.addEventListener('click', function () { setTimeout(look, 0); }, true);
    // The Coach screen is where it matters: ask the gateway again on the way there.
    window.addEventListener('hashchange', function () {
      var now = route();
      if (now !== lastRoute && onCoach()) refresh(); else update();
      lastRoute = now;
    });
    // Until a profile is signed in openGym names no Coach: ask now and then.
    setInterval(function () { if (!open) refresh(); }, 60000);
  }

  try {
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', function () { try { start(); } catch (e) { console.warn('openGym Coach consent:', e); } });
  } catch (e) { console.warn('openGym Coach consent:', e); }
})();
