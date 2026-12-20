// A page that becomes visible should show fresh work without waiting for the next interval.
export function pollWhileVisible(
  interval: number,
  read: (signal: AbortSignal) => Promise<void>,
  immediate = true,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let running = false;

  function schedule() {
    if (!signal.aborted && !document.hidden) timer = window.setTimeout(poll, interval);
  }

  async function poll() {
    if (running || signal.aborted || document.hidden) return;
    running = true;
    try {
      await read(signal);
    } finally {
      running = false;
      schedule();
    }
  }

  function visibilityChanged() {
    window.clearTimeout(timer);
    if (!document.hidden) void poll();
  }

  document.addEventListener("visibilitychange", visibilityChanged);
  if (immediate) void poll();
  else schedule();
  return () => {
    controller.abort();
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", visibilityChanged);
  };
}
