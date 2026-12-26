import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Brake for calls to ONE courier aggregator (each aggregator has its own: aggregatorLimiterShared.ts), so one aggregator rate limiting us never slows the other.
 *
 * Two limits, both adaptive:
 *  - calls in flight at once (`allowed`), and
 *  - calls STARTED per second (`rate`). Aggregators such as Shiprocket limit requests per second, not open connections: production logs (2026-12-02) showed
 *    7,119 HTTP 429 answers in a day from Shiprocket, while lowering the number of open calls alone never stopped them because each call is quick.
 * A 429 halves both (once per burst: eight 429s in a row are one signal) AND pauses every caller until the aggregator's Retry-After has passed, so the
 * waiting calls do not all come back at the same moment and get refused again. A 5xx (struggling, not refusing) eases off by a quarter. After a few
 * quiet seconds the limits grow back step by step while calls keep succeeding.
 *
 * Two lanes. Bookings, cancels and anything a person waits for use the normal lane. Background work (routing codes for labels, pickup requests, the
 * tracking poll, weight-dispute import, balance checks) runs inside `inBackground()` and only gets a slot when no normal call is waiting, and never
 * more than half of the allowance.
 */
const background = new AsyncLocalStorage<boolean>();
/** Runs `fn` with every aggregator call inside it in the background lane. */
export const inBackground = <T>(fn: () => Promise<T>): Promise<T> => background.run(true, fn);

// Which waiting call goes first: the one whose BOOKING started earliest. Without it a batch of 64 bookings took turns call by call (64 order creations,
// then 64 serviceability checks...), so nothing finished for 20 s and then everything at once; now bookings finish one after another, steadily.
const priority = new AsyncLocalStorage<number>();
/** Runs `fn` with its aggregator calls ranked by `key` (lower first; the time the booking started). */
export const withPriority = <T>(key: number, fn: () => Promise<T>): Promise<T> => priority.run(key, fn);
type Waiter = { key: number; go: () => void };
const enqueue = (list: Waiter[], w: Waiter) => { let i = list.length; while (i > 0 && list[i - 1].key > w.key) i--; list.splice(i, 0, w); };

export type RateOptions = { start: number; min: number; max: number }; // calls started per second
const NO_RATE: RateOptions = { start: Infinity, min: Infinity, max: Infinity };

export class AdaptiveLimiter {
  private active = 0;
  private lowActive = 0;
  private allowed: number;
  private rate: number;
  private nextStart = 0;
  private cooldownUntil = 0;
  private okStreak = 0;
  private lastTooMany = 0;
  private readonly waiters: Waiter[] = [];
  private readonly lowWaiters: Array<() => void> = [];
  private readonly pacing: Waiter[] = []; // calls holding a slot, waiting for their turn in the per-second schedule (or for a 429 pause to end)
  private ticking = false;

  private readonly recentStarts: number[] = []; // start times of the calls of the last second (to learn a rate on the first 429)

  constructor(private readonly max: number, private readonly min = 4, start = 24, private readonly now: () => number = Date.now, private rates: RateOptions = NO_RATE, private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))) {
    this.allowed = Math.max(min, Math.min(start, max));
    this.rate = rates.start;
  }

  private lowRoom() { return this.active < this.allowed && this.lowActive < Math.max(1, Math.floor(this.allowed / 2)) && !this.waiters.length; }

  /** Runs `fn` as soon as a slot is free (first come, first served; background work only after every waiting normal call), spaced to the current rate. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const low = background.getStore() === true;
    const key = low ? Infinity : priority.getStore() ?? this.now(); // background work goes after every normal call
    if (low) {
      if (this.lowRoom()) { this.active += 1; this.lowActive += 1; }
      else await new Promise<void>((resolve) => this.lowWaiters.push(resolve));
    } else if (this.active >= this.allowed) await new Promise<void>((go) => enqueue(this.waiters, { key, go }));
    else this.active += 1;
    try {
      if (Number.isFinite(this.rate) || this.now() < this.cooldownUntil) await new Promise<void>((go) => { enqueue(this.pacing, { key, go }); this.tick(); });
      if (!Number.isFinite(this.rate)) { const t = this.now(); this.recentStarts.push(t); while (this.recentStarts.length && t - this.recentStarts[0] > 1000) this.recentStarts.shift(); }
      return await fn();
    } finally { this.active -= 1; if (low) this.lowActive -= 1; this.drain(); }
  }

  // Lets the next call go when the aggregator's pause is over and its turn in the per-second schedule has come, earliest booking first.
  private tick() {
    if (this.ticking) return;
    for (;;) {
      if (!this.pacing.length) return;
      const t = this.now();
      const at = Math.max(this.cooldownUntil, Number.isFinite(this.rate) ? this.nextStart : 0);
      if (at > t) { this.ticking = true; void this.sleep(at - t).then(() => { this.ticking = false; this.tick(); }); return; }
      if (Number.isFinite(this.rate)) this.nextStart = t + 1000 / this.rate;
      this.pacing.shift()!.go();
    }
  }

  /** The aggregator said "too many requests": halve the limits (once per burst) and pause every caller for `retryAfterMs`. */
  tooMany(retryAfterMs = 1000) {
    this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + Math.min(Math.max(retryAfterMs, 250), 10_000));
    // No per-second limit yet (an aggregator whose limit nobody knows, e.g. Lorrigo): learn it from this first 429. The calls started in the last second
    // were too many, so the rate becomes 70% of that (at least 1/s) and from then on adapts like a configured one (up to 3x what was seen).
    if (!Number.isFinite(this.rate)) {
      const t = this.now(); const seen = this.recentStarts.filter((s) => t - s <= 1000).length;
      this.rates = { start: Math.max(1, seen * 0.7), min: 1, max: Math.max(3, seen * 3) };
      this.rate = this.rates.start; this.nextStart = t; this.lastTooMany = t; this.okStreak = 0;
      this.allowed = Math.max(this.min, Math.floor(this.allowed * 0.5));
      return;
    }
    this.backOff(0.5, 0.7); // calls at once halve; the rate drops by 30% (halving it kept the average far below what the aggregator allows)
  }

  /** The aggregator answered 5xx (it is struggling, not refusing): ease off by a quarter, once per burst. */
  strained() { this.backOff(0.75, 0.75); }

  private backOff(factor: number, rateFactor: number) {
    const t = this.now();
    if (t - this.lastTooMany < 1500) return;
    this.lastTooMany = t;
    this.allowed = Math.max(this.min, Math.floor(this.allowed * factor));
    if (Number.isFinite(this.rate)) this.rate = Math.max(this.rates.min, this.rate * rateFactor);
    this.okStreak = 0;
  }

  /** A call went through: after a few good calls and a quiet pause since the last 429, grow again (never above the ceilings). */
  ok() {
    this.okStreak += 1;
    if (this.okStreak >= 5 && this.now() - this.lastTooMany > 3000) {
      this.okStreak = 0;
      if (this.allowed < this.max) this.allowed = Math.min(this.max, Math.ceil(this.allowed * 1.5));
      // The rate grows more carefully (+20%) than it shrinks: a refused call costs more than a slightly slower batch.
      if (Number.isFinite(this.rate) && this.rate < this.rates.max) this.rate = Math.min(this.rates.max, this.rate * 1.2);
      this.drain();
    }
  }

  /** Roughly how long a call asked for now would wait: the aggregator's pause, plus the calls queued ahead of it at the current per-second rate. */
  waitMs(): number {
    const pause = Math.max(0, this.cooldownUntil - this.now());
    return Number.isFinite(this.rate) ? pause + ((this.waiters.length + this.pacing.length) * 1000) / this.rate : pause;
  }

  get state() { return { allowed: this.allowed, active: this.active, waiting: this.waiters.length, background: this.lowActive, backgroundWaiting: this.lowWaiters.length, ...(Number.isFinite(this.rate) ? { perSecond: Math.round(this.rate * 10) / 10 } : {}) }; }

  // Hands freed slots to waiting calls, normal ones first. A slot is counted for the waiter here, so `run` does not count it twice.
  private drain() {
    while (this.active < this.allowed && this.waiters.length) { this.active += 1; this.waiters.shift()!.go(); }
    while (this.lowWaiters.length && this.lowRoom()) { this.active += 1; this.lowActive += 1; this.lowWaiters.shift()!(); }
  }
}
