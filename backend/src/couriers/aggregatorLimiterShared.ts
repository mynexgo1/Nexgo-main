import { config } from '../config.js';
import { AdaptiveLimiter, type RateOptions } from './aggregatorLimiter.js';

// One brake PER aggregator in this process (API and worker each have their own): Shiprocket refusing us with 429 must not slow Lorrigo, and the
// reverse. Calls at once start at half the ceiling and grow within seconds; 429 / 5xx make each one back off on its own (couriers/aggregatorLimiter.ts).
// Shiprocket also limits calls per SECOND (production, 2026-12-02: 7,119 HTTP 429 in a day), so it gets a rate that starts at SHIPROCKET_RATE_START
// and adapts between 1 and SHIPROCKET_RATE_MAX from its answers. Lorrigo has never answered 429 in production, so only the 429 handling applies to it.
const rates: Record<string, RateOptions> = {
  shiprocket: { start: config.SHIPROCKET_RATE_START, min: 1, max: Math.max(config.SHIPROCKET_RATE_START, config.SHIPROCKET_RATE_MAX) },
};
const limiters = new Map<string, AdaptiveLimiter>();
export function limiterFor(aggregator: string): AdaptiveLimiter {
  let l = limiters.get(aggregator);
  if (!l) {
    l = new AdaptiveLimiter(config.AGGREGATOR_MAX_CONCURRENCY, 4, Math.max(16, Math.floor(config.AGGREGATOR_MAX_CONCURRENCY / 2)), Date.now, rates[aggregator]);
    limiters.set(aggregator, l);
  }
  return l;
}
/** The longest wait any aggregator's queued calls face right now. The assign queue takes no new orders while it is long: they would only queue here,
 *  each booking would take longer, and the per-booking time limit would start failing them. */
export function aggregatorWaitMs(): number {
  let ms = 0; for (const l of limiters.values()) ms = Math.max(ms, l.waitMs()); return ms;
}
