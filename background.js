const timersKey = 'course-timers';
const sessionPrefix = 'watch-session:';
const resetPrefix = 'course-reset:';
let pendingUpdate = Promise.resolve();

function pauseTimer(timer, now) {
  return {
    elapsedMs: timer.elapsedMs + Math.max(0, now - timer.startedAt),
    startedAt: null,
  };
}

async function setTimerRunning(course, running) {
  const { [timersKey]: timers = {} } = await chrome.storage.local.get(timersKey);
  const current = timers[course] ?? { elapsedMs: 0, startedAt: null };
  if (running === (current.startedAt !== null)) return;

  const now = Date.now();
  if (running) {
    for (const [key, timer] of Object.entries(timers)) {
      if (timer.startedAt !== null) timers[key] = pauseTimer(timer, now);
    }
    timers[course] = { elapsedMs: current.elapsedMs, startedAt: now };
  } else {
    timers[course] = pauseTimer(current, now);
  }

  await chrome.storage.local.set({ [timersKey]: timers });
}

async function clearCourseStats(course, videoKeys) {
  const records = await chrome.storage.local.get(null);
  const timers = records[timersKey] ?? {};
  const current = timers[course] ?? { elapsedMs: 0, startedAt: null };
  timers[course] = {
    elapsedMs: 0,
    startedAt: current.startedAt === null ? null : Date.now(),
  };
  const updates = {
    [timersKey]: timers,
    [resetPrefix + encodeURIComponent(course)]: crypto.randomUUID(),
  };
  for (const [key, record] of Object.entries(records)) {
    if (!key.startsWith(sessionPrefix)) continue;

    const courseData = record.courses?.[course];
    if (courseData?.videos) {
      delete courseData.videos;
      updates[key] = record;
    }

    if (record.videos && videoKeys.length > 0) {
      let changed = false;
      for (const videoKey of videoKeys) {
        if (Object.hasOwn(record.videos, videoKey)) {
          delete record.videos[videoKey];
          changed = true;
        }
      }
      if (changed) updates[key] = record;
    }
  }

  await chrome.storage.local.set(updates);
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (typeof message?.course !== 'string') return;

  if (message.type === 'clear-course-stats') {
    const videoKeys = Array.isArray(message.videoKeys)
      ? message.videoKeys.filter((key) => typeof key === 'string')
      : [];
    pendingUpdate = pendingUpdate
      .then(() => clearCourseStats(message.course, videoKeys))
      .then(
        () => reply({ ok: true }),
        () => reply({ ok: false }),
      );
    return true;
  }

  if (message.type !== 'set-course-timer' || typeof message.running !== 'boolean') return;

  // 多个标签页的计时操作按顺序写入，每次最多开启一门课的计时。
  pendingUpdate = pendingUpdate
    .then(() => setTimerRunning(message.course, message.running))
    .then(
      () => reply({ ok: true }),
      () => reply({ ok: false }),
    );
  return true;
});
