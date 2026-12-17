/* Fixed-answer website chat assistant (WolffApps template).
 * Every reply is a canned answer from answers.json. Nothing typed here is stored.
 * Clone for a client: edit answers.json, the CSS variables in chat.css and WORKER_URL below. */
(function () {
  'use strict';

  // ---- Config ---------------------------------------------------------------
  // Paste the deployed Cloudflare Worker URL here (see chatbot/DEPLOY.md).
  // Empty = offline mode: the built-in keyword matcher answers everything.
  var WORKER_URL = 'https://wolffapps-chat.wolffapps.workers.dev';
  var TIMEOUT_MS = 9000;       // fall back to the local matcher after this (Worker budget is ~8 s incl. one retry)
  var PAGE_AI_CAP = 40;        // hard cap on Worker calls per page load, on top of the 20 per 10 min limit
  var MIN_DELAY_MS = 350;      // brief "typing" pause for local answers
  var MOBILE_QUERY = '(max-width: 600px)';

  // ---- Matcher (shared by browser and Node tests) ---------------------------
  function lowerText(raw) {
    return String(raw || '')
      .replace(/[\u2018\u2019\u02BC]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stem(t) {
    if (t.length > 4 && /ies$/.test(t)) return t.slice(0, -3) + 'y';
    if (t.length > 3 && /s$/.test(t) && !/(ss|us|is)$/.test(t)) return t.slice(0, -1);
    return t;
  }

  function tokens(raw) {
    var s = lowerText(raw).replace(/'/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
    return s ? s.split(' ').map(stem) : [];
  }

  function editDistanceAtMostOne(a, b) {
    if (a === b) return true;
    var la = a.length, lb = b.length;
    if (Math.abs(la - lb) > 1) return false;
    var i = 0, j = 0, edits = 0;
    while (i < la && j < lb) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (la > lb) i++; else if (lb > la) j++; else { i++; j++; }
    }
    return edits + (la - i) + (lb - j) <= 1;
  }

  var NON_LATIN_LETTER = /(?=\p{L})\P{Script=Latin}/u;

  function createMatcher(data) {
    var byId = {};
    data.answers.forEach(function (a) { byId[a.id] = a; });

    var forced = (data.forced || []).map(function (group) {
      return {
        category: group.category,
        id: group.id,
        nonLatinScript: !!group.nonLatinScript,
        afterAmounts: !!group.afterAmounts,
        res: group.patterns.map(function (p) { return new RegExp(p, 'iu'); })
      };
    });

    var published = (data.publishedAmounts || []).map(Number);

    // Pre-stem keywords once; keep the highest weight for duplicates.
    var topics = data.answers.filter(function (a) { return !a.internal && a.keywords && Object.keys(a.keywords).length; })
      .map(function (a) {
        var map = {};
        Object.keys(a.keywords).forEach(function (k) {
          var key = tokens(k).join(' ');
          if (!key) return;
          map[key] = Math.max(map[key] || 0, a.keywords[k]);
        });
        return { id: a.id, keys: Object.keys(map).map(function (k) { return { k: k, w: map[k], single: k.indexOf(' ') < 0 }; }) };
      });

    function forcedCheck(raw) {
      var low = lowerText(raw), g, grp;
      for (g = 0; g < forced.length; g++) {
        grp = forced[g];
        if (grp.afterAmounts) continue;
        if (grp.nonLatinScript && NON_LATIN_LETTER.test(raw)) return { id: grp.id, reason: grp.category };
        for (var r = 0; r < grp.res.length; r++) {
          if (grp.res[r].test(low)) return { id: grp.id, reason: grp.category };
        }
      }
      // Any dollar amount that isn't a published price is treated as a custom quote.
      var m, re = /\$\s?(\d[\d,]*(?:\.\d+)?)\s*(k\b)?/g;
      while ((m = re.exec(low))) {
        var n = parseFloat(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1);
        if (published.indexOf(n) < 0) return { id: 'fallback', reason: 'custom_price' };
      }
      // Groups marked afterAmounts (non-fallback answers such as location_international) only win
      // when no risky group and no custom price matched.
      for (g = 0; g < forced.length; g++) {
        grp = forced[g];
        if (!grp.afterAmounts) continue;
        for (var r2 = 0; r2 < grp.res.length; r2++) {
          if (grp.res[r2].test(low)) return { id: grp.id, reason: grp.category };
        }
      }
      return null;
    }

    function topicScores(raw) {
      var toks = tokens(raw);
      var padded = ' ' + toks.join(' ') + ' ';
      var long = toks.filter(function (t) { return t.length >= 6; });
      return topics.map(function (t) {
        var score = 0;
        t.keys.forEach(function (key) {
          if (padded.indexOf(' ' + key.k + ' ') >= 0) { score += key.w; return; }
          if (key.single && key.k.length >= 6) {
            for (var i = 0; i < long.length; i++) {
              if (editDistanceAtMostOne(key.k, long[i])) { score += key.w * 0.7; return; }
            }
          }
        });
        return { id: t.id, score: score };
      });
    }

    function match(raw) {
      var text = String(raw || '');
      if (text.length > (data.maxLength || 300)) return { id: 'too_long', reason: 'length' };
      if (!text.trim()) return { id: 'fallback', reason: 'empty' };
      var f = forcedCheck(text);
      if (f) return f;
      var best = { id: 'fallback', score: 0 };
      topicScores(text).forEach(function (s) { if (s.score > best.score) best = s; });
      if (best.score < (data.minScore || 3)) return { id: 'fallback', reason: 'no_match', score: best.score };
      return { id: best.id, reason: 'keywords', score: best.score };
    }

    return { match: match, forcedCheck: forcedCheck, topicScores: topicScores, get: function (id) { return byId[id] || byId.fallback; }, has: function (id) { return !!byId[id]; } };
  }

  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined' && module.exports) module.exports = { createMatcher: createMatcher, tokens: tokens };
    return;
  }

  // ---- Widget ---------------------------------------------------------------
  var script = document.currentScript;
  var ANSWERS_URL = new URL('answers.json', script ? script.src : location.href).href;

  var data, matcher, ui;
  var els = {};
  var started = false, busy = false, sentTimes = [], aiCalls = 0;
  var mq = window.matchMedia(MOBILE_QUERY);
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') el.textContent = attrs[k];
      else if (k === 'class') el.className = attrs[k];
      else el.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) el.appendChild(c); });
    return el;
  }

  var ICON_CHAT = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.6c-.5.4-1.3.1-1.3-.6V16A2.5 2.5 0 0 1 4 13.5v-8Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="16.5" cy="9.5" r="1.6" fill="var(--chat-accent)"/></svg>';
  var ICON_CLOSE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  var ICON_SEND = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="M5 12h13M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function build() {
    els.root = h('div', { class: 'cw', id: 'cw-root' });
    els.launcher = h('button', { class: 'cw-launcher', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'cw-panel' });
    els.launcher.innerHTML = ICON_CHAT;
    els.launcherLabel = h('span', { class: 'cw-launcher-label', text: ui.launcher });
    els.launcher.appendChild(els.launcherLabel);

    els.panel = h('div', { class: 'cw-panel', id: 'cw-panel', role: 'dialog', 'aria-label': ui.title, hidden: '' });
    var close = h('button', { class: 'cw-close', type: 'button', 'aria-label': ui.close });
    close.innerHTML = ICON_CLOSE;
    var head = h('div', { class: 'cw-head' }, [
      h('div', { class: 'cw-head-text' }, [
        h('p', { class: 'cw-title', text: ui.title }),
        h('p', { class: 'cw-sub', text: ui.subtitle })
      ]),
      close
    ]);
    els.log = h('div', { class: 'cw-log', role: 'log', 'aria-live': 'polite', 'aria-relevant': 'additions text', tabindex: '-1' });
    els.input = h('input', { id: 'cw-input', class: 'cw-input', type: 'text', maxlength: String(data.maxLength || 300), autocomplete: 'off', enterkeyhint: 'send', placeholder: ui.placeholder });
    els.send = h('button', { class: 'cw-send', type: 'submit', 'aria-label': ui.send });
    els.send.innerHTML = ICON_SEND;
    els.form = h('form', { class: 'cw-form', novalidate: '' }, [
      h('label', { class: 'cw-sr', for: 'cw-input', text: ui.inputLabel }),
      els.input, els.send
    ]);
    var foot = h('div', { class: 'cw-foot' }, [els.form, h('p', { class: 'cw-disclaimer', text: ui.disclaimer })]);
    els.panel.appendChild(head);
    els.panel.appendChild(els.log);
    els.panel.appendChild(foot);
    els.root.appendChild(els.panel);
    els.root.appendChild(els.launcher);
    document.body.appendChild(els.root);

    els.launcher.addEventListener('click', function () { isOpen() ? closePanel(true) : openPanel(); });
    close.addEventListener('click', function () { closePanel(true); });
    els.form.addEventListener('submit', function (e) { e.preventDefault(); submit(els.input.value); });
    els.panel.addEventListener('keydown', onKeydown);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && isOpen()) { e.preventDefault(); closePanel(true); } });
    var onMq = function () { if (isOpen()) applyMode(); };
    if (mq.addEventListener) mq.addEventListener('change', onMq); else mq.addListener(onMq);
  }

  function isOpen() { return els.launcher.getAttribute('aria-expanded') === 'true'; }

  function applyMode() {
    var modal = mq.matches;
    els.panel.setAttribute('aria-modal', modal ? 'true' : 'false');
    document.documentElement.classList.toggle('cw-lock', modal);
  }

  function openPanel() {
    els.panel.hidden = false;
    els.root.setAttribute('data-open', 'true');
    els.launcher.setAttribute('aria-expanded', 'true');
    els.launcherLabel.textContent = ui.close;
    applyMode();
    if (!started) {
      started = true;
      addBot({ text: ui.first, chips: data.startChips }, { nudge: false });
    }
    els.input.focus({ preventScroll: true });
  }

  function closePanel(returnFocus) {
    els.panel.hidden = true;
    els.root.removeAttribute('data-open');
    els.launcher.setAttribute('aria-expanded', 'false');
    els.launcherLabel.textContent = ui.launcher;
    document.documentElement.classList.remove('cw-lock');
    if (returnFocus) els.launcher.focus();
  }

  function onKeydown(e) {
    if (e.key !== 'Tab' || !mq.matches) return;   // focus trap only for the full-screen mobile sheet
    var f = Array.prototype.filter.call(
      els.panel.querySelectorAll('button, [href], input, [tabindex]:not([tabindex="-1"])'),
      function (el) { return !el.disabled && el.offsetParent !== null; });
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  // Keep the latest question at the top of the log so a long answer is read from its start.
  function scrollLog() {
    var users = els.log.querySelectorAll('.cw-user');
    var anchor = users.length ? users[users.length - 1] : null;
    var top = anchor ? anchor.offsetTop - 12 : els.log.scrollHeight;
    els.log.scrollTop = Math.min(top, els.log.scrollHeight);
  }

  function goTo(href) {
    var target = href && href.charAt(0) === '#' ? document.getElementById(href.slice(1)) : null;
    closePanel(false);
    if (!target) { if (href) location.hash = href; els.launcher.focus(); return; }
    target.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'start' });
    var field = target.querySelector('input:not([type="hidden"]), select, textarea');
    if (field) { field.focus({ preventScroll: true }); }
    else { if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }); }
  }

  function linkButton(label, href, cls) {
    var a = h('a', { class: cls, href: href, text: label });
    a.addEventListener('click', function (e) { e.preventDefault(); goTo(href); });
    return a;
  }

  function clearTransient() {
    Array.prototype.forEach.call(els.log.querySelectorAll('.cw-chips, .cw-nudge'), function (n) { n.remove(); });
  }

  function addUser(text) {
    clearTransient();
    els.log.appendChild(h('div', { class: 'cw-msg cw-user' }, [
      h('span', { class: 'cw-sr', text: 'You said: ' }),
      h('p', { text: text })
    ]));
    scrollLog();
  }

  function addBot(ans, opts) {
    opts = opts || {};
    var msg = h('div', { class: 'cw-msg cw-bot' }, [
      h('span', { class: 'cw-sr', text: 'Assistant: ' }),
      h('p', { text: ans.text })
    ]);
    if (ans.link) msg.appendChild(linkButton(ans.link.label, ans.link.href, 'cw-link'));
    els.log.appendChild(msg);

    var chips = (ans.chips || []).filter(function (id) { return matcher.has(id); });
    if (chips.length) {
      var group = h('div', { class: 'cw-chips', role: 'group', 'aria-label': 'Suggested questions' });
      chips.forEach(function (id) {
        var a = matcher.get(id);
        var b = h('button', { type: 'button', class: 'cw-chip' + (id === data.primaryChip ? ' cw-chip-primary' : ''), text: a.label || id });
        b.addEventListener('click', function () { chooseChip(id); });
        group.appendChild(b);
      });
      els.log.appendChild(group);
    }
    var isFallback = /^fallback/.test(ans.id || '');
    if (opts.nudge !== false && !isFallback && ans.id !== 'too_long' && ans.id !== 'rate_limited') {
      var nudge = h('p', { class: 'cw-nudge' });
      nudge.appendChild(document.createTextNode(ui.nudgeText + ' '));
      nudge.appendChild(linkButton(ui.nudgeLink, ui.nudgeHref, 'cw-nudge-link'));
      els.log.appendChild(nudge);
    }
    scrollLog();
  }

  function showTyping() {
    var t = h('div', { class: 'cw-typing', 'aria-hidden': 'true' }, [h('span'), h('span'), h('span')]);
    els.log.appendChild(t);
    scrollLog();
    return t;
  }

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function rateLimited() {
    var rl = data.rateLimit || {};
    var win = (Number(rl.windowSeconds) > 0 ? Number(rl.windowSeconds) : 600) * 1000;
    var max = Number(rl.max) > 0 ? Number(rl.max) : 20;
    var now = Date.now();
    sentTimes = sentTimes.filter(function (t) { return now - t < win; });
    if (sentTimes.length >= max) return true;
    sentTimes.push(now);
    return false;
  }

  function askWorker(text) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, TIMEOUT_MS);
    return fetch(WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text }),
      credentials: 'omit',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (!r.ok) throw new Error('status');
      return r.json();
    }).then(function (j) {
      clearTimeout(timer);
      // Only trust a known ID; the text shown always comes from the local table.
      if (!j || typeof j.id !== 'string' || !matcher.has(j.id) || j.source === 'error') throw new Error('bad');
      return j.id;
    }).catch(function (err) { clearTimeout(timer); throw err; });
  }

  function resolve(text) {
    // Length, risky intents and rate limits are decided locally first, so they never reach the Worker.
    if (rateLimited()) return Promise.resolve('rate_limited');
    var local = matcher.match(text);
    if (local.reason !== 'keywords' && local.reason !== 'no_match') return Promise.resolve(local.id);
    if (!WORKER_URL || aiCalls >= PAGE_AI_CAP) return Promise.resolve(local.id);
    aiCalls++;
    return askWorker(text).catch(function () { return local.id; });
  }

  function submit(raw) {
    var text = String(raw || '').trim();
    if (!text || busy) return;
    busy = true;
    els.input.value = '';
    addUser(text.length > 400 ? text.slice(0, 400) + '…' : text);
    var typing = showTyping();
    var t0 = Date.now();
    resolve(text).then(function (id) {
      var left = MIN_DELAY_MS - (Date.now() - t0);
      return left > 0 ? wait(left).then(function () { return id; }) : id;
    }).catch(function () { return 'fallback'; }).then(function (id) {
      typing.remove();
      addBot(matcher.get(id));
      busy = false;
    });
  }

  function chooseChip(id) {
    if (busy) return;
    var a = matcher.get(id);
    addUser(a.label || id);
    busy = true;
    var typing = showTyping();
    wait(MIN_DELAY_MS).then(function () {
      typing.remove();
      addBot(a);
      busy = false;
      els.input.focus({ preventScroll: true });
    });
  }

  function init() {
    fetch(ANSWERS_URL, { credentials: 'omit' })
      .then(function (r) { if (!r.ok) throw new Error('answers'); return r.json(); })
      .then(function (json) {
        data = json; ui = json.ui; matcher = createMatcher(json);
        build();
      })
      .catch(function () { /* No answers file: show no widget rather than a broken one. */ });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
