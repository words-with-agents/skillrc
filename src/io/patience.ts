const TICKS = 10;

/**
 * Calls `expired` once `ms` have passed in which this process could also read an answer, and returns
 * what cancels it. After a long synchronous step, Node runs the timers that came due before it reads
 * what arrived meanwhile, so a plain timer would give up on a server that did answer.
 */
export function expireAfter(ms: number, expired: () => void, { unref = false } = {}): () => void {
  const tick = ms / TICKS;
  let left = TICKS;
  let since = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const blocked = now - since > 2 * tick + 1;
    since = now;
    if (blocked || --left > 0) return;
    clearInterval(timer);
    expired();
  }, tick);
  if (unref) timer.unref();
  return () => clearInterval(timer);
}

/** `AbortSignal.timeout`, for a request that is under way while another source's turn blocks. */
export function patientTimeout(ms: number): AbortSignal {
  const controller = new AbortController();
  const expired = () =>
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  expireAfter(ms, expired, { unref: true });
  return controller.signal;
}
