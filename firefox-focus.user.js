// ==UserScript==
// @name         Firefox 网页停留 · focus-tracker
// @namespace    https://github.com/panxixii/bilibili-study-timer
// @version      1.0.0
// @description  将前台网页停留时段发送给本机 focus-tracker
// @match        http://*/*
// @match        https://*/*
// @noframes
// @run-at       document-start
// @connect      127.0.0.1
// @grant        GM_info
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_xmlhttpRequest
// @grant        window.onurlchange
// @downloadURL  none
// @updateURL    none
// ==/UserScript==

(function () {
  'use strict';

  if (GM_info.isIncognito !== false) return;
  if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return;

  const endpoint = 'http://127.0.0.1:27150/api/browser-activity';
  const prefix = 'visit:';
  const idleMs = 180_000;
  const checkpointMs = 30_000;
  const maxGapMs = 75_000;
  const retentionMs = 7 * 24 * 60 * 60 * 1000;
  let open;
  let lastInput = 0;
  let focused = false;
  let sending = false;

  function pageUrl() {
    const url = new URL(location.href);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href.length <= 1024 ? url.href : null;
  }

  function title() {
    return [...document.title].slice(0, 200).join('');
  }

  function record(end, currentTitle) {
    if (!open || end <= open.start_ms || end - open.start_ms > maxGapMs) return;
    const bytes = crypto.getRandomValues(new Uint8Array(18));
    const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    GM_setValue(`${prefix}${end}:${id}`, { ...open, id, title: currentTitle || open.title, end_ms: end });
  }

  function deliver() {
    if (sending) return;
    const cutoff = Date.now() - retentionMs;
    const keys = GM_listValues().filter((key) => key.startsWith(prefix)).sort();
    const batch = [];
    const overflow = keys.length - 4000;
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      const segment = GM_getValue(key);
      if (index < overflow || !segment || segment.end_ms < cutoff) {
        GM_deleteValue(key);
      } else {
        batch.push({ key, segment });
        if (batch.length === 20) break;
      }
    }
    if (!batch.length) return;

    sending = true;
    GM_xmlhttpRequest({
      method: 'POST',
      url: endpoint,
      headers: { 'Content-Type': 'application/json', 'X-Focus-Tracker-Collector': '1' },
      data: JSON.stringify({ segments: batch.map(({ segment }) => segment) }),
      responseType: 'json',
      anonymous: true,
      redirect: 'error',
      timeout: 3000,
      onload({ status, response }) {
        sending = false;
        if (status !== 200 || response?.ok !== true) return;
        for (const { key } of batch) GM_deleteValue(key);
        if (focused && batch.length === 20) deliver();
      },
      onerror() { sending = false; },
      ontimeout() { sending = false; },
      onabort() { sending = false; },
    });
  }

  function update(forceInactive = false) {
    const now = Date.now();
    const active = !forceInactive && document.visibilityState === 'visible' && document.hasFocus();
    const gainedFocus = active && !focused;
    if (gainedFocus) lastInput = now;
    focused = active;

    const idleDeadline = lastInput + idleMs;
    const url = active && now < idleDeadline ? pageUrl() : null;
    const changed = url !== open?.url;
    const checkpoint = open && (changed || now - open.start_ms >= checkpointMs);
    if (checkpoint) {
      record(Math.min(now, idleDeadline), changed ? undefined : title());
      open = undefined;
    }
    if (url && !open) open = { url, title: title(), start_ms: now };
    if (checkpoint || gainedFocus) deliver();
  }

  function onInput(event) {
    if (!event.isTrusted || !focused) return;
    if (Date.now() - lastInput >= idleMs) update();
    lastInput = Date.now();
    if (!open) update();
  }

  window.addEventListener('focus', () => update());
  window.addEventListener('blur', () => update(true));
  window.addEventListener('pagehide', () => update(true));
  window.addEventListener('pageshow', () => update());
  window.addEventListener('urlchange', () => update());
  document.addEventListener('visibilitychange', () => update());
  for (const event of ['keydown', 'pointerdown', 'pointermove', 'wheel', 'touchstart']) {
    window.addEventListener(event, onInput, { capture: true, passive: true });
  }
  setInterval(() => update(), 1000);
  update();
})();
