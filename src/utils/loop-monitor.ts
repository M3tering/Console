import type { Logger } from './logger';

/** Logs when the event loop was blocked long enough for the Console to stop answering
 * (pages, gateways and meters all wait while it is). Cheap: one timer, no sampling. */
export function watchEventLoop(logger: Logger, thresholdMs = 2000, intervalMs = 500, now: () => number = Date.now): () => void {
  let expected = now() + intervalMs, lastReport = -Infinity;
  const timer = setInterval(() => {
    const current = now(), lag = current - expected;
    expected = current + intervalMs;
    // At most one line every 30 seconds, so a struggling server is not also flooded with logs.
    if (lag >= thresholdMs && current - lastReport >= 30000) {
      lastReport = current;
      logger.warn(`The Console was unresponsive for ${(lag / 1000).toFixed(1)} s (event loop blocked). Pages and gateways waited meanwhile.`);
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
