const timersKey = 'course-timers';
const dailyActualKey = 'course-daily-actual';
const sessionPrefix = 'watch-session:';
const resetPrefix = 'course-reset:';
let pendingUpdate = Promise.resolve();

function pauseTimer(timer, now) {
  return {
    elapsedMs: timer.elapsedMs + Math.max(0, now - timer.startedAt),
    startedAt: null,
  };
}

function beijingDateKey(timestamp) {
  const date = new Date(timestamp + 8 * 60 * 60 * 1000);
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${date.getUTCFullYear()}-${month}-${day}`;
}

function nextBeijingDay(timestamp) {
  const date = new Date(timestamp + 8 * 60 * 60 * 1000);
  return (
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) -
    8 * 60 * 60 * 1000
  );
}

// 把计时区间按北京时间零点切分，保存每天的实际耗时。
function addDailyInterval(days, startedAt, endedAt) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt <= startedAt) return;

  let cursor = startedAt;
  while (cursor < endedAt) {
    const boundary = nextBeijingDay(cursor);
    const segmentEnd = Math.min(endedAt, boundary);
    const date = beijingDateKey(cursor);
    days[date] = (days[date] ?? 0) + segmentEnd - cursor;
    cursor = segmentEnd;
  }
}

async function getCourseDailyActual(course) {
  const now = Date.now();
  const records = await chrome.storage.local.get([timersKey, dailyActualKey]);
  const timer = records[timersKey]?.[course];
  const days = { ...(records[dailyActualKey]?.[course] ?? {}) };
  if (timer && timer.startedAt !== null) addDailyInterval(days, timer.startedAt, now);
  return { ok: true, days, today: beijingDateKey(now) };
}

async function setTimerRunning(course, running) {
  const records = await chrome.storage.local.get([timersKey, dailyActualKey]);
  const timers = records[timersKey] ?? {};
  const dailyActual = records[dailyActualKey] ?? {};
  const current = timers[course] ?? { elapsedMs: 0, startedAt: null };
  if (running === (current.startedAt !== null)) return;

  const now = Date.now();
  if (running) {
    for (const [key, timer] of Object.entries(timers)) {
      if (timer.startedAt !== null) {
        const days = (dailyActual[key] ??= {});
        addDailyInterval(days, timer.startedAt, now);
        timers[key] = pauseTimer(timer, now);
      }
    }
    timers[course] = { elapsedMs: current.elapsedMs, startedAt: now };
  } else {
    const days = (dailyActual[course] ??= {});
    addDailyInterval(days, current.startedAt, now);
    timers[course] = pauseTimer(current, now);
  }

  await chrome.storage.local.set({ [timersKey]: timers, [dailyActualKey]: dailyActual });
}

async function clearCourseStats(course, videoKeys) {
  const records = await chrome.storage.local.get(null);
  const timers = records[timersKey] ?? {};
  const dailyActual = records[dailyActualKey] ?? {};
  delete dailyActual[course];
  const current = timers[course] ?? { elapsedMs: 0, startedAt: null };
  timers[course] = {
    elapsedMs: 0,
    startedAt: current.startedAt === null ? null : Date.now(),
  };
  const updates = {
    [timersKey]: timers,
    [dailyActualKey]: dailyActual,
    [resetPrefix + encodeURIComponent(course)]: crypto.randomUUID(),
  };
  for (const [key, record] of Object.entries(records)) {
    if (!key.startsWith(sessionPrefix)) continue;

    const courseData = record.courses?.[course];
    if (courseData?.videos || courseData?.dailyVideos) {
      delete courseData.videos;
      delete courseData.dailyVideos;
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

  if (message.type === 'get-course-daily-actual') {
    pendingUpdate = pendingUpdate.then(() => getCourseDailyActual(message.course)).then(
      (result) => reply(result),
      () => reply({ ok: false }),
    );
    return true;
  }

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
