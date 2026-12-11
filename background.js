const extension = globalThis.browser ?? globalThis.chrome;
const timersKey = 'course-timers';
let pendingUpdate = Promise.resolve();

function pauseTimer(timer, now) {
  return {
    elapsedMs: timer.elapsedMs + Math.max(0, now - timer.startedAt),
    startedAt: null,
  };
}

async function setTimerRunning(course, running) {
  const { [timersKey]: timers = {} } = await extension.storage.local.get(timersKey);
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

  await extension.storage.local.set({ [timersKey]: timers });
}

extension.runtime.onMessage.addListener((message, _sender, reply) => {
  if (
    message?.type !== 'set-course-timer' ||
    typeof message.course !== 'string' ||
    typeof message.running !== 'boolean'
  )
    return;

  // 多个标签页的开始和暂停操作按顺序写入，每次最多开启一门课的计时。
  pendingUpdate = pendingUpdate
    .then(() => setTimerRunning(message.course, message.running))
    .then(
      () => reply({ ok: true }),
      () => reply({ ok: false }),
    );
  return true;
});

if (typeof importScripts === 'function') importScripts('activity.js');
