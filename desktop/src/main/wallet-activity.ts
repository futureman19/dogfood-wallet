export function onScreenLock(emitter: {
  on(event: 'lock-screen', listener: () => void): unknown;
  off(event: 'lock-screen', listener: () => void): unknown;
}, lock: () => void) {
  emitter.on('lock-screen', lock);
  return () => { emitter.off('lock-screen', lock); };
}

type Schedule = (tick: () => void, ms: number) => () => void;
const schedule: Schedule = (tick, ms) => {
  const timer = setInterval(tick, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/** Main process only. The store remains the sole owner of the lock deadline. */
export function walletActivity(store: { status(): { unlocked: boolean }; touch(): void }, idleSeconds: () => number, every: Schedule = schedule) {
  let cancel: (() => void) | undefined;
  function stop() { cancel?.(); cancel = undefined; }
  function bridgeCall() { if (store.status().unlocked) store.touch(); }
  function start() {
    if (cancel || !store.status().unlocked) return;
    cancel = every(() => {
      if (!store.status().unlocked) { stop(); return; }
      let seconds: number;
      try { seconds = idleSeconds(); } catch { return; } // No reading is not evidence of activity.
      if (seconds >= 0 && seconds < 60) store.touch();
    }, 30_000);
  }
  return {start, stop, bridgeCall};
}
