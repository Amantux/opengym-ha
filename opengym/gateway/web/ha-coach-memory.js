// openGym inside Home Assistant: the Coach's memory and persona (docs/contract.md §6.6).
//
// Adds a "Coach memory" button to the Coach chat's header (beside its ⋯). It opens a sheet with
// two tabs: Memory (MEMORY.md, notes the Coach should always know) and Persona (SOUL.md, how the
// Coach should coach you, used only while "Use a persona" is on). The documents belong to the
// signed-in profile; the gateway works out which one from Home Assistant's sign-in (or, with
// direct access, openGym's own), never from anything this page sends.
//
// Each Coach answer in the chat also gets a "Save to memory" control: it opens a small editor
// filled with the answer (or the part of it you selected) to cut down to the one fact worth
// keeping, and appends that as a dated note to Memory (POST ha/coach-memory/memory/append).
// A Coach answer is upstream's `.chat .msgs > .msg.coach` with a direct `.bub` child (a message
// of yours is `.msg.user`; the typing dots are `.bub.typing`, an error `.bub.err`, a proposal
// card has no `.bub`). The first child of `.msgs` is the fixed greeting and is left alone.
//
// Everything it looks for is upstream's markup; when it is not there, there is no button, never
// an error in the app. Labels are English only, like ha-coach.js.
(function () {
  'use strict';
  if (window.opengymCoachMemory) return;
  window.opengymCoachMemory = true;

  var URL_BASE = 'ha/coach-memory'; // relative: under ingress it stays inside the ingress path
  var ICON = '<path d="M6 3h9l3 3v15H6z"/><path d="M9 9h6M9 13h6M9 17h4"/>';
  var NET_ERROR = 'Could not reach openGym. Check your connection, then try again.';
  var NOTE_LIMIT = 600;
  var NOTE_ICON = '<path d="M12 5v14M5 12h14"/>';

  var CSS = [
    '#og-mem-open{display:flex;align-items:center;justify-content:center;flex:none;width:36px;height:36px;margin-inline-end:8px;padding:0;border:0;border-radius:50%;cursor:pointer;background:var(--surface,#2c2c2e);color:var(--acc-ink,#30d158)}',
    '#og-mem-open svg,#og-mem svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round}',
    '#og-mem-open:focus-visible,#og-mem button:focus-visible,#og-mem textarea:focus-visible,#og-mem input:focus-visible{outline:2px solid var(--label,#fff);outline-offset:2px}',
    '#og-mem{position:fixed;inset:0;z-index:60;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,.5)}',
    '#og-mem .og-sheet{box-sizing:border-box;width:100%;max-width:640px;max-height:min(90vh,calc(100dvh - 8px));overflow-y:auto;overflow-x:hidden;',
    'background:var(--bg-el,#1c1c1e);color:var(--label,#fff);border-radius:var(--r-xl,20px) var(--r-xl,20px) 0 0;',
    'padding:12px 18px calc(20px + var(--sab,0px));display:flex;flex-direction:column;gap:12px;animation:og-mem-up .3s ease}',
    '@keyframes og-mem-up{from{transform:translateY(24px);opacity:0}to{transform:none;opacity:1}}',
    '@media (prefers-reduced-motion:reduce){#og-mem .og-sheet{animation:none}}',
    '#og-mem .og-head{display:flex;align-items:center;gap:8px}',
    '#og-mem h2{flex:1;margin:0;font-size:var(--fs-title3,20px);font-weight:700}',
    '#og-mem .og-x{width:36px;height:36px;padding:0;border:0;border-radius:50%;cursor:pointer;background:var(--surface,#2c2c2e);color:var(--label,#fff);font:inherit;font-size:20px;line-height:1}',
    '#og-mem .og-tabs{display:flex;gap:4px;padding:3px;border-radius:10px;background:var(--surface,#2c2c2e)}',
    '#og-mem .og-tabs button{flex:1;min-height:36px;border:0;border-radius:8px;cursor:pointer;background:transparent;color:var(--label-2,#aaa);font:inherit;font-weight:600}',
    '#og-mem .og-tabs button[aria-selected="true"]{background:var(--bg-el,#1c1c1e);color:var(--label,#fff)}',
    '#og-mem p{margin:0;font-size:var(--fs-footnote,13px);color:var(--label-2,#aaa)}',
    '#og-mem label.og-toggle{display:flex;align-items:center;gap:10px;min-height:44px;font-weight:600}',
    '#og-mem label.og-toggle input{width:22px;height:22px;margin:0;accent-color:var(--acc,#30d158)}',
    '#og-mem textarea{box-sizing:border-box;width:100%;min-height:40vh;resize:vertical;padding:10px 12px;border:1px solid var(--sep,rgba(255,255,255,.15));border-radius:12px;',
    'background:var(--surface,#2c2c2e);color:var(--label,#fff);font:inherit;font-size:16px;line-height:1.4}',
    '#og-mem textarea:disabled{opacity:.6}',
    '#og-mem .og-foot{display:flex;align-items:center;gap:12px}',
    '#og-mem .og-count{flex:1;font-size:var(--fs-footnote,13px);color:var(--label-2,#aaa);font-variant-numeric:tabular-nums}',
    '#og-mem .og-count.over{color:var(--red,#ff453a);font-weight:600}',
    '#og-mem .og-save{min-height:44px;padding:0 22px;border:0;border-radius:22px;cursor:pointer;background:var(--acc,#30d158);color:var(--on-acc,#000);font:inherit;font-weight:600}',
    '#og-mem .og-save:disabled{opacity:.5;cursor:default}',
    '#og-mem .og-msg{font-size:var(--fs-footnote,13px)}',
    '#og-mem .og-msg.err{color:var(--red,#ff453a)}',
    '#og-mem .og-msg.ok{color:var(--acc-ink,#30d158)}',
    '.og-note{display:flex;flex-direction:column;align-items:flex-start;gap:6px;margin-top:2px}',
    '.og-note button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:44px;padding:0 14px;border:0;border-radius:22px;cursor:pointer;font:inherit;font-size:var(--fs-footnote,13px);font-weight:600}',
    '.og-note button:focus-visible,.og-note textarea:focus-visible{outline:2px solid var(--label,#fff);outline-offset:2px}',
    '.og-note button:disabled{opacity:.5;cursor:default}',
    '.og-note .og-note-btn{background:transparent;color:var(--label-2,#aaa);padding:0 10px}',
    '.og-note .og-note-btn svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round}',
    '.og-note .og-note-btn.done{color:var(--acc-ink,#30d158)}',
    '.og-note .og-note-ed{box-sizing:border-box;display:flex;flex-direction:column;gap:8px;width:min(520px,calc(100vw - 48px));max-width:100%;padding:10px;border-radius:14px;background:var(--bg-el,#1c1c1e);color:var(--label,#fff)}',
    '.og-note .og-note-ed[hidden]{display:none}',
    '.og-note textarea{box-sizing:border-box;width:100%;min-height:88px;resize:vertical;padding:8px 10px;border:1px solid var(--sep,rgba(255,255,255,.15));border-radius:10px;background:var(--surface,#2c2c2e);color:var(--label,#fff);font:inherit;font-size:16px;line-height:1.4}',
    '.og-note .og-note-foot{display:flex;align-items:center;gap:8px}',
    '.og-note .og-note-count{flex:1;font-size:var(--fs-footnote,13px);color:var(--label-2,#aaa);font-variant-numeric:tabular-nums}',
    '.og-note .og-note-cancel{background:var(--surface,#2c2c2e);color:var(--label,#fff)}',
    '.og-note .og-note-save{background:var(--acc,#30d158);color:var(--on-acc,#000)}',
    '.og-note .og-note-open{background:var(--surface,#2c2c2e);color:var(--label,#fff)}',
    '.og-note .og-note-msg{font-size:var(--fs-footnote,13px);color:var(--label-2,#aaa)}',
    '.og-note .og-note-msg.err{color:var(--red,#ff453a)}',
    '.og-note .og-note-msg:empty{display:none}',
  ].join('\n');

  var TEXT = {
    memory: {
      tab: 'Memory',
      help: 'Notes the Coach always knows about you: injuries, schedule, equipment, what worked and what did not. Markdown is fine.',
      placeholder: '- Left shoulder impingement since 2024: no overhead pressing above 40 kg\n- I travel every other week, hotel gym only',
    },
    soul: {
      tab: 'Persona',
      help: 'How the Coach should coach you: tone, priorities, how hard to push, what never to suggest. Used only while the persona is on.',
      placeholder: '',
    },
  };

  var data = null;     // the last GET: { memory, soul, soul_enabled, limits, soul_template }
  var tab = 'memory';
  var draft = { memory: '', soul: '' };
  var saving = false;
  var lastFocus = null;
  var root, area, count, save, msg, toggle, toggleRow, help, tabs = {};

  function route() { return location.hash.replace(/^#/, '').split('?')[0]; }

  function svg(icon) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + icon + '</svg>'; }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  // The server's own message when it sent one (they are written for people), else a fixed one.
  function errorOf(r) {
    return r.json().then(function (j) { return (j && typeof j.error === 'string' && j.error) || fallback(r.status); },
      function () { return fallback(r.status); });
  }
  function fallback(status) {
    if (status === 413) return 'That is longer than the limit. Shorten it, then save again.';
    if (status === 401 || status === 403) return 'Could not tell who you are. Reload openGym, then try again.';
    return 'openGym could not save this (error ' + status + '). Try again in a moment.';
  }

  function request(method, sub, body) {
    var init = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    return fetch(URL_BASE + sub, init).then(function (r) {
      if (r.ok) return r.json();
      return errorOf(r).then(function (m) { var e = new Error(m); e.status = r.status; throw e; });
    }, function () { throw new Error(NET_ERROR); });
  }

  function say(text, kind) {
    msg.textContent = text || '';
    msg.className = 'og-msg' + (kind ? ' ' + kind : '');
  }

  function limit() { return (data && data.limits && data.limits[tab]) || (tab === 'soul' ? 4000 : 8000); }

  function refresh() {
    if (!root) return;
    var n = area.value.length, max = limit();
    count.textContent = n.toLocaleString('en') + ' / ' + max.toLocaleString('en') + ' characters' + (n > max ? ', ' + (n - max).toLocaleString('en') + ' over' : '');
    count.className = 'og-count' + (n > max ? ' over' : '');
    var changed = data && area.value !== (data[tab] || '');
    save.disabled = saving || !data || n > max || !changed;
    save.textContent = saving ? 'Saving\u2026' : 'Save';
    area.disabled = !data;
    toggle.disabled = saving || !data;
  }

  function show(which) {
    draft[tab] = area.value;
    tab = which;
    for (var k in tabs) tabs[k].setAttribute('aria-selected', String(k === which));
    help.textContent = TEXT[which].help;
    area.placeholder = TEXT[which].placeholder;
    area.setAttribute('aria-label', which === 'soul' ? 'Persona (SOUL.md)' : 'Memory (MEMORY.md)');
    toggleRow.hidden = which !== 'soul';
    area.value = draft[which];
    say('');
    refresh();
  }

  function doSave() {
    if (saving || save.disabled) return;
    var which = tab, text = area.value;
    saving = true;
    say('');
    refresh();
    // Memory also says which text it replaces, so a note saved from the chat meanwhile (or on
    // another device) is refused with 409 instead of being overwritten.
    var body = which === 'memory' && data.memory_etag ? { text: text, base: data.memory_etag } : { text: text };
    request('PUT', '/' + which, body).then(function (out) {
      data[which] = typeof out[which] === 'string' ? out[which] : text;
      if (which === 'memory' && typeof out.memory_etag === 'string') data.memory_etag = out.memory_etag;
      if (tab === which && area.value === text) area.value = data[which];
      draft[which] = data[which];
      say(which === 'soul' ? 'Persona saved.' : 'Memory saved. The Coach reads it with every request.', 'ok');
    }, function (e) {
      say(e.message + ' Your text is still here.', 'err');
    }).then(function () { saving = false; refresh(); });
  }

  function doToggle() {
    var on = toggle.checked;
    saving = true;
    say('');
    refresh();
    request('PUT', '/settings', { soul_enabled: on }).then(function (out) {
      data.soul_enabled = out.soul_enabled === true;
      toggle.checked = data.soul_enabled;
      // Turning it on with nothing written yet offers the starter persona to edit (not saved yet).
      if (on && !area.value.trim() && !(data.soul || '').trim() && data.soul_template) {
        area.value = data.soul_template;
        say('Persona on. A starter persona is filled in below: edit it, then Save.', 'ok');
      } else {
        say(on ? 'Persona on. The Coach follows it from the next request.' : 'Persona off. It is kept, but the Coach no longer uses it.', 'ok');
      }
    }, function (e) {
      toggle.checked = !on;
      say(e.message, 'err');
    }).then(function () { saving = false; refresh(); });
  }

  function focusables() {
    return Array.prototype.filter.call(root.querySelectorAll('button,textarea,input'), function (e) {
      return !e.disabled && !e.closest('[hidden]');
    });
  }

  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key !== 'Tab') return;
    var f = focusables();
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  function close() {
    if (!root) return;
    draft[tab] = area.value;
    var unsaved = data && (draft.memory !== data.memory || draft.soul !== data.soul);
    if (unsaved && !window.confirm('Close without saving? Your unsaved changes will be lost.')) return;
    document.removeEventListener('keydown', onKey, true);
    root.parentNode && root.parentNode.removeChild(root);
    root = null;
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch (e) { /* gone */ }
  }

  function build() {
    root = el('div');
    root.id = 'og-mem';
    var sheet = el('div', 'og-sheet');
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-labelledby', 'og-mem-title');
    var head = el('div', 'og-head');
    var title = el('h2', null, 'Coach memory');
    title.id = 'og-mem-title';
    var x = el('button', 'og-x', '\u00d7');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.addEventListener('click', close);
    head.appendChild(title);
    head.appendChild(x);
    var bar = el('div', 'og-tabs');
    bar.setAttribute('role', 'tablist');
    ['memory', 'soul'].forEach(function (k) {
      var b = el('button', null, TEXT[k].tab);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.addEventListener('click', function () { if (!saving) show(k); });
      tabs[k] = b;
      bar.appendChild(b);
    });
    help = el('p');
    toggleRow = el('label', 'og-toggle');
    toggle = el('input');
    toggle.type = 'checkbox';
    toggle.addEventListener('change', doToggle);
    toggleRow.appendChild(toggle);
    toggleRow.appendChild(document.createTextNode('Use a persona (SOUL.md)'));
    area = el('textarea');
    area.spellcheck = true;
    area.addEventListener('input', function () { say(''); refresh(); });
    var privacy = el('p', null, 'Both are sent to the AI provider your Coach uses, with every Coach request of this profile. Other profiles cannot see them.');
    var foot = el('div', 'og-foot');
    count = el('span', 'og-count');
    count.setAttribute('aria-live', 'polite');
    save = el('button', 'og-save', 'Save');
    save.type = 'button';
    save.addEventListener('click', doSave);
    foot.appendChild(count);
    foot.appendChild(save);
    msg = el('div', 'og-msg');
    msg.setAttribute('role', 'status');
    [head, bar, help, toggleRow, area, foot, msg, privacy].forEach(function (n) { sheet.appendChild(n); });
    root.appendChild(sheet);
    root.addEventListener('click', function (e) { if (e.target === root) close(); });
  }

  function open() {
    if (root) return;
    lastFocus = document.activeElement;
    data = null;
    draft = { memory: '', soul: '' };
    tab = 'memory';
    build();
    document.body.appendChild(root);
    document.addEventListener('keydown', onKey, true);
    show('memory');
    say('Loading\u2026');
    tabs.memory.focus();
    request('GET', '').then(function (d) {
      if (!root) return;
      data = { memory: String(d.memory || ''), soul: String(d.soul || ''), soul_enabled: d.soul_enabled === true, limits: d.limits || {}, soul_template: String(d.soul_template || ''), memory_etag: typeof d.memory_etag === 'string' ? d.memory_etag : '' };
      draft = { memory: data.memory, soul: data.soul };
      toggle.checked = data.soul_enabled;
      area.value = draft[tab];
      say('');
      refresh();
      area.focus();
    }, function (e) {
      if (root) say(e.message === NET_ERROR ? NET_ERROR : 'Could not load the Coach memory: ' + e.message, 'err');
    });
  }

  // After a note was appended: an open sheet shows the new memory, unless its Memory text has
  // unsaved edits; those are kept, and their Save is then refused (stale base) rather than
  // overwriting the note.
  function noteSaved(out) {
    if (!root || !data || typeof out.memory !== 'string') return;
    var mine = tab === 'memory' ? area.value : draft.memory;
    if (mine !== data.memory) return;
    data.memory = out.memory;
    data.memory_etag = typeof out.memory_etag === 'string' ? out.memory_etag : '';
    draft.memory = out.memory;
    if (tab === 'memory') area.value = out.memory;
    refresh();
  }

  function hasClass(e, c) { return !!(e && e.classList && e.classList.contains(c)); }

  function answerText(bub) {
    var t = typeof bub.innerText === 'string' && bub.innerText ? bub.innerText : bub.textContent || '';
    return String(t).replace(/\n{3,}/g, '\n\n').trim();
  }

  // The person's selection, when it lies inside this answer.
  function selectionIn(bub) {
    try {
      var sel = window.getSelection && window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
      if (!bub.contains(sel.anchorNode) || !bub.contains(sel.focusNode)) return '';
      return String(sel.toString()).trim();
    } catch (e) { return ''; }
  }

  function noteControl(bub) {
    var wrap = el('div', 'og-note');
    var btn = el('button', 'og-note-btn');
    btn.type = 'button';
    btn.setAttribute('aria-expanded', 'false');
    var label = el('span', null, 'Save to memory');
    btn.innerHTML = svg(NOTE_ICON);
    btn.appendChild(label);
    var ed = el('div', 'og-note-ed');
    ed.hidden = true;
    var box = el('textarea');
    box.setAttribute('aria-label', 'Note to save to Coach memory');
    box.setAttribute('maxlength', String(NOTE_LIMIT));
    var foot = el('div', 'og-note-foot');
    var count = el('span', 'og-note-count');
    var cancel = el('button', 'og-note-cancel', 'Cancel');
    cancel.type = 'button';
    var saveBtn = el('button', 'og-note-save', 'Save');
    saveBtn.type = 'button';
    var note = el('div', 'og-note-msg');
    note.setAttribute('role', 'status');
    [count, cancel, saveBtn].forEach(function (n) { foot.appendChild(n); });
    [box, foot, note].forEach(function (n) { ed.appendChild(n); });
    wrap.appendChild(btn);
    wrap.appendChild(ed);
    var busy = false, timer = null;

    function counted() {
      var n = box.value.length;
      count.textContent = n.toLocaleString('en') + ' / ' + NOTE_LIMIT + ' characters';
      saveBtn.disabled = busy || !box.value.trim() || n > NOTE_LIMIT;
      saveBtn.textContent = busy ? 'Saving\u2026' : 'Save';
      cancel.disabled = busy;
      box.disabled = busy;
    }
    function tell(text, kind, withOpen) {
      note.textContent = text || '';
      note.className = 'og-note-msg' + (kind ? ' ' + kind : '');
      if (withOpen) {
        var b = el('button', 'og-note-open', 'Open Coach memory');
        b.type = 'button';
        b.addEventListener('click', function () { try { open(); } catch (e) { /* never the app's problem */ } });
        note.appendChild(document.createTextNode(' '));
        note.appendChild(b);
      }
    }
    function shut() {
      ed.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      tell('');
    }
    function flash(text) {
      label.textContent = text;
      btn.className = 'og-note-btn done';
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { label.textContent = 'Save to memory'; btn.className = 'og-note-btn'; }, 2500);
    }
    // Keep a mouse selection alive through the click (a press on a button would clear it).
    btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    btn.addEventListener('click', function () {
      if (!ed.hidden) { shut(); return; }
      var t = selectionIn(bub) || answerText(bub);
      box.value = t.length > NOTE_LIMIT ? t.slice(0, NOTE_LIMIT).trim() : t;
      ed.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      tell(t.length > NOTE_LIMIT ? 'Cut to ' + NOTE_LIMIT + ' characters. Keep the one fact worth remembering.' : '');
      counted();
      box.focus();
    });
    box.addEventListener('input', function () { tell(''); counted(); });
    ed.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || busy) return;
      e.preventDefault();
      e.stopPropagation();
      shut();
      btn.focus();
    });
    cancel.addEventListener('click', function () { shut(); btn.focus(); });
    saveBtn.addEventListener('click', function () {
      if (busy || saveBtn.disabled) return;
      busy = true;
      tell('');
      counted();
      request('POST', '/memory/append', { text: box.value }).then(function (out) {
        shut();
        flash(out && out.duplicate ? 'Already in memory' : 'Saved to memory');
        noteSaved(out || {});
        btn.focus();
      }, function (e) {
        if (e.status === 409) tell(e.message, 'err', true);
        else tell(e.message + ' Your note is still here.', 'err');
      }).then(function () { busy = false; counted(); });
    });
    return wrap;
  }

  function directBub(m) {
    for (var i = 0; i < m.children.length; i++) if (hasClass(m.children[i], 'bub')) return m.children[i];
    return null;
  }

  // Adds the control to each Coach answer not seen yet. Cheap: one pass over the list's children.
  function decorate(list) {
    var kids = list.children;
    for (var i = 1; i < kids.length; i++) { // 0: the greeting
      var m = kids[i];
      if (!hasClass(m, 'msg') || !hasClass(m, 'coach') || m.getAttribute('data-og-mem')) continue;
      var bub = directBub(m);
      if (!bub || hasClass(bub, 'typing') || hasClass(bub, 'err') || !answerText(bub)) continue;
      m.setAttribute('data-og-mem', '1');
      m.appendChild(noteControl(bub));
    }
  }

  var observer = null, observed = null;
  function watchChat() {
    var list = route() === '/coach' ? document.querySelector('.chat .msgs') : null;
    if (list === observed) { if (list && !observer) decorate(list); return; }
    if (observer) observer.disconnect();
    observed = list;
    if (!list) return;
    if (typeof MutationObserver === 'function') {
      // childList of the list only: a new message is a new child; our own controls go deeper.
      observer = observer || new MutationObserver(function () { try { if (observed) decorate(observed); } catch (e) { /* stay as we are */ } });
      observer.observe(list, { childList: true });
    }
    decorate(list);
  }

  // The button, in the Coach chat's header before its last button (the ⋯).
  function dock() {
    var btn = document.getElementById('og-mem-open');
    var hdr = route() === '/coach' ? document.querySelector('.chat .chat-hdr') : null;
    if (!hdr) { if (btn && btn.parentNode) btn.parentNode.removeChild(btn); return; }
    if (btn && btn.parentNode === hdr) return;
    if (!btn) {
      btn = el('button');
      btn.id = 'og-mem-open';
      btn.type = 'button';
      btn.innerHTML = svg(ICON);
      btn.setAttribute('aria-label', 'Coach memory');
      btn.title = 'Coach memory';
      btn.addEventListener('click', function () { try { open(); } catch (e) { console.warn('openGym Coach memory:', e); } });
    }
    var buttons = hdr.querySelectorAll('button.iconbtn');
    var last = buttons.length ? buttons[buttons.length - 1] : null;
    if (last && last.parentNode === hdr) hdr.insertBefore(btn, last); else hdr.appendChild(btn);
  }

  function start() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    // The app has no event for "rendered": look twice a second, like ha-coach.js.
    setInterval(function () {
      try { dock(); } catch (e) { /* stay as we are */ }
      try { watchChat(); } catch (e) { /* stay as we are */ }
    }, 500);
  }

  try {
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start);
  } catch (e) { /* never the app's problem */ }
})();
