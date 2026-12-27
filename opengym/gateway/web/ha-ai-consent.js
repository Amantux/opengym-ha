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
// The sheet opens on the Coach screen until it is answered; "Not now" holds it back until the
// next visit to openGym. The small "Home Assistant AI" chip on the Coach screen opens it again,
// to read where the data goes or to withdraw. It works the same from the sidebar and on openGym's
// own address (its requests are relative); if anything here fails the app goes on as if this
// script were not there. Labels are English only.
(function () {
  'use strict';
  if (window.opengymAiConsent) return;
  window.opengymAiConsent = true;

  var ROUTE = 'og-ha/v1/coach-consent';
  var LATER_KEY = 'og_ai_consent_later';

  // Colours and type come from openGym's own theme variables, like ha-coach.js.
  var CSS = [
    '#og-aic-scrim{position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.5)}',
    '#og-aic{position:fixed;z-index:61;bottom:0;inset-inline:max(0px,calc(50vw - 408px));max-height:85vh;overflow-y:auto;box-sizing:border-box;padding:20px 20px calc(20px + var(--sab,0px));border-radius:16px 16px 0 0;background:var(--surface-raised,#2c2c2e);color:var(--label,#fff);font:inherit;font-size:var(--fs-body,16px);line-height:1.45;box-shadow:0 -8px 28px -8px rgba(0,0,0,.6);overflow-wrap:anywhere}',
    '#og-aic h2{margin:0 0 12px;font-size:var(--fs-title3,20px);font-weight:700}',
    '#og-aic p{margin:0 0 12px}',
    '#og-aic .og-aic-where{font-weight:600}',
    '#og-aic .og-aic-muted{color:var(--label-2,rgba(235,235,245,.6));font-size:var(--fs-subhead,15px)}',
    '#og-aic .og-aic-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}',
    '#og-aic button{flex:1 1 140px;min-height:48px;padding:0 16px;border:0;border-radius:24px;cursor:pointer;font:inherit;font-weight:600;font-size:var(--fs-subhead,15px);background:var(--fill,rgba(120,120,128,.24));color:var(--label,#fff)}',
    '#og-aic button.og-aic-main{background:var(--acc,#30d158);color:var(--on-acc,#000)}',
    '#og-aic button:disabled{opacity:.5;cursor:default}',
    '#og-aic button:focus-visible,#og-aic-chip:focus-visible{outline:2px solid var(--label,#fff);outline-offset:2px}',
    '#og-aic-chip{position:fixed;z-index:45;top:calc(8px + var(--sat,0px));left:50%;transform:translateX(-50%);height:32px;padding:0 12px;border:0;border-radius:16px;cursor:pointer;font:inherit;font-size:var(--fs-footnote,13px);font-weight:600;background:var(--surface-raised,#2c2c2e);color:var(--acc-ink,#30d158);box-shadow:0 4px 14px -4px rgba(0,0,0,.5)}',
    '#og-aic-chip[hidden]{display:none}',
    '@media (prefers-reduced-motion:no-preference){#og-aic{animation:og-aic-in .2s ease-out}@keyframes og-aic-in{from{transform:translateY(24px);opacity:0}}}',
  ].join('\n');

  var view = null;       // what the gateway said last
  var coachHere = false; // openGym's Coach is on, through Home Assistant
  var open = null;       // the sheet, while it is shown
  var chip;
  var lastRoute = '';

  function route() { return location.hash.replace(/^#/, '').split('?')[0]; }
  function onCoach() { return /^\/coach(\/|$)/.test(route()); }
  function later() { try { return sessionStorage.getItem(LATER_KEY) === '1'; } catch (e) { return false; } }
  function setLater() { try { sessionStorage.setItem(LATER_KEY, '1'); } catch (e) { /* asked again, that is all */ } }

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

  // Nothing left to ask: a yes to the AI and, when there is a backup, to that one too.
  function settled() { return !!(view.consented && (!view.backup || view.backup.consented)); }

  function update() {
    var show = !!(view && onCoach());
    chip.hidden = !show || !!open;
    if (show && !settled() && !open && !later()) showSheet();
  }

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

  function close(reason) {
    if (!open) return;
    if (reason === 'later' && view && !settled()) setLater();
    document.removeEventListener('keydown', open.keys, true);
    open.scrim.remove();
    open.sheet.remove();
    var back = open.back;
    open = null;
    update();
    if (back && back.focus && document.contains(back)) back.focus();
  }

  function post(action, button) {
    button.disabled = true;
    var body = { action: action };
    if (action === 'agree') {
      body.backend_key = view.backend.key;
      if (view.backup) body.backup_key = view.backup.key;
    }
    return getJson(ROUTE, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) {
        // 409: Home Assistant moved to another AI while this was open: show that one instead.
        if (r.json && typeof r.json.consented === 'boolean') view = r.json;
        var wasOpen = !!open;
        close();
        if (wasOpen && (r.status === 409 || !r.ok)) showSheet(r.status === 409 ? 'Home Assistant now uses another AI. Read where it goes, then decide.' : 'That did not work. Try again in a moment.');
      })
      .catch(function () {
        button.disabled = false;
        if (open) open.note.textContent = 'openGym could not be reached. Try again in a moment.';
      });
  }

  function showSheet(notice) {
    if (open || !view) return;
    var backend = view.backend;
    var backup = view.backup;
    var askBackup = !!(view.consented && !settled()); // a yes to the first AI, none yet to the backup
    var scrim = document.createElement('div');
    scrim.id = 'og-aic-scrim';
    var sheet = document.createElement('div');
    sheet.id = 'og-aic';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-labelledby', 'og-aic-title');
    var title = text('h2', '', askBackup ? 'Also use a backup AI for the Coach?' : view.consented ? 'The Coach uses Home Assistant\u2019s AI' : 'Send your training to Home Assistant\u2019s AI?');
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
      sheet.appendChild(text('p', 'og-aic-muted', 'You already agreed to ' + backend.label + '. Until you agree to the backup too, only that one is asked.'));
    } else if (view.consented && view.record) {
      sheet.appendChild(text('p', 'og-aic-muted', 'You agreed on ' + when(view.record.consented_at) + '. Withdraw and the Coach stops sending anything until you agree again.'));
    } else if (view.record) {
      sheet.appendChild(text('p', 'og-aic-muted', 'You agreed earlier for ' + view.record.backend_label + '. Home Assistant now uses another AI, so you are asked again.'));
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
    if (view.consented && !askBackup) {
      add('Withdraw consent', '', function (b) { post('withdraw', b); });
      add('Close', 'og-aic-main', function () { close(); });
    } else {
      if (askBackup) add('Withdraw consent', '', function (b) { post('withdraw', b); });
      add('Not now', '', function () { close('later'); });
      add('Agree', 'og-aic-main', function (b) { post('agree', b); }).disabled = !backend;
    }
    sheet.appendChild(row);

    // Esc is "Not now"; Tab stays inside the sheet.
    var keys = function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close('later'); return; }
      if (e.key !== 'Tab') return;
      var live = buttons.filter(function (b) { return !b.disabled; });
      if (!live.length) { e.preventDefault(); return; }
      var first = live[0], last = live[live.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (live.indexOf(document.activeElement) < 0) { e.preventDefault(); first.focus(); }
    };
    scrim.addEventListener('click', function () { close('later'); });
    open = { scrim: scrim, sheet: sheet, keys: keys, note: note, back: document.activeElement };
    document.addEventListener('keydown', keys, true);
    document.body.appendChild(scrim);
    document.body.appendChild(sheet);
    chip.hidden = true;
    var focus = buttons.filter(function (b) { return !b.disabled; })[0];
    if (focus) focus.focus();
  }

  function start() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    chip = text('button', '', 'Home Assistant AI');
    chip.id = 'og-aic-chip';
    chip.type = 'button';
    chip.hidden = true;
    chip.setAttribute('aria-label', 'Where the Coach sends your data');
    chip.addEventListener('click', function () { try { showSheet(); } catch (e) { console.warn('openGym Coach consent:', e); } });
    document.body.appendChild(chip);
    refresh();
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
