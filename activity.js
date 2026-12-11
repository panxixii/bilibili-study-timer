(function () {
  'use strict';

  const api = globalThis.browser ?? globalThis.chrome;
  const endpoint = 'http://127.0.0.1:27150/api/browser-activity';
  const alarm = 'browser-activity';
  const openKey = 'browser-activity-open';
  const outboxKey = 'browser-activity-outbox';
  const idleSeconds = 180;
  const maxGapMs = 75_000;
  const retentionMs = 7 * 24 * 60 * 60 * 1000;
  let pending = Promise.resolve();
  let sending = false;

  function serialize(action) {
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  }

  async function selectedPage() {
    const [window, idle] = await Promise.all([
      api.windows.getLastFocused({ windowTypes: ['normal'] }),
      api.idle.queryState(idleSeconds),
    ]);
    if (!window.focused || window.incognito || idle !== 'active') return null;

    const [tab] = await api.tabs.query({ active: true, windowId: window.id });
    if (!tab?.url || tab.incognito || !/^https?:\/\//i.test(tab.url)) return null;

    const url = new URL(tab.url);
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    if (url.href.length > 1024) return null;
    return { url: url.href, title: [...(tab.title ?? '')].slice(0, 200).join('') };
  }

  async function checkpoint(now, page, periodic) {
    const { [openKey]: open } = await api.storage.session.get(openKey);
    const changed = open?.url !== page?.url;
    const gap = open ? now - open.start_ms : 0;
    if (open && (changed || periodic) && gap > 0 && gap <= maxGapMs) {
      const { [outboxKey]: outbox = [] } = await api.storage.local.get(outboxKey);
      const segment = {
        id: open.id,
        url: open.url,
        title: changed ? open.title : page.title || open.title,
        start_ms: open.start_ms,
        end_ms: now,
      };
      await api.storage.local.set({
        [outboxKey]: [...outbox.filter((item) => item.end_ms >= now - retentionMs), segment].slice(-4000),
      });
    }

    if (page) {
      const start = open && !changed && !periodic && gap >= 0 && gap <= maxGapMs ? open.start_ms : now;
      const id = start === open?.start_ms && !changed ? open.id : crypto.randomUUID();
      if (id !== open?.id || page.title !== open.title) {
        await api.storage.session.set({ [openKey]: { ...page, id, start_ms: start } });
      }
    } else if (open) {
      await api.storage.session.remove(openKey);
    }
  }

  async function deliver() {
    if (sending) return;
    sending = true;
    try {
      while (true) {
        const batch = await serialize(async () => {
          const { [outboxKey]: outbox = [] } = await api.storage.local.get(outboxKey);
          const cutoff = Date.now() - retentionMs;
          const current = outbox.filter((item) => item.end_ms >= cutoff);
          if (current.length !== outbox.length) {
            await api.storage.local.set({ [outboxKey]: current });
          }
          return current.slice(0, 20);
        });
        if (!batch.length) return;

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Focus-Tracker-Collector': '1' },
          body: JSON.stringify({ segments: batch }),
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) return;
        const result = await response.json();
        if (result.ok !== true) return;

        const sent = new Set(batch.map(({ id }) => id));
        await serialize(async () => {
          const { [outboxKey]: outbox = [] } = await api.storage.local.get(outboxKey);
          await api.storage.local.set({ [outboxKey]: outbox.filter(({ id }) => !sent.has(id)) });
        });
      }
    } catch {
      // The next checkpoint retries delivery if the local daemon is unavailable.
    } finally {
      sending = false;
    }
  }

  function observe({ periodic = false, inactive = false } = {}) {
    const now = Date.now();
    const page = inactive ? Promise.resolve(null) : selectedPage().catch(() => null);
    void serialize(async () => checkpoint(now, await page, periodic)).then(deliver, () => {});
  }

  async function start() {
    try {
      if (!await api.alarms.get(alarm)) await api.alarms.create(alarm, { periodInMinutes: 0.5 });
    } finally {
      observe();
    }
  }

  api.windows.onFocusChanged.addListener((windowId) => {
    observe({ inactive: windowId === api.windows.WINDOW_ID_NONE });
  });
  api.tabs.onActivated.addListener(() => observe());
  api.tabs.onRemoved.addListener(() => observe());
  api.tabs.onUpdated.addListener((_tabId, change, tab) => {
    if (tab.active && (change.url !== undefined || change.title !== undefined)) observe();
  });
  api.idle.setDetectionInterval(idleSeconds);
  api.idle.onStateChanged.addListener((state) => observe({ inactive: state !== 'active' }));
  api.alarms.onAlarm.addListener(({ name }) => {
    if (name === alarm) observe({ periodic: true });
  });
  api.runtime.onStartup.addListener(() => void start().catch(() => {}));
  api.runtime.onInstalled.addListener(() => void start().catch(() => {}));
  void start().catch(() => {});
})();
