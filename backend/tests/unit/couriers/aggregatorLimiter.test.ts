import { describe, expect, it } from 'vitest';
import { AdaptiveLimiter, inBackground, withPriority } from '../../../src/couriers/aggregatorLimiter.js';

const clock = () => { let t = 1_000_000; return { now: () => t, advance: (ms: number) => { t += ms; } }; };
const gate = () => { let release!: () => void; const p = new Promise<void>((r) => { release = r; }); return { p, release }; };

describe('AdaptiveLimiter', () => {
  it('runs up to the allowance at once and makes the rest wait their turn, in order', async () => {
    const limiter = new AdaptiveLimiter(10, 2, 3);
    const gates = [gate(), gate(), gate(), gate(), gate()];
    const started: number[] = [];
    const runs = gates.map((g, i) => limiter.run(async () => { started.push(i); await g.p; }));
    await Promise.resolve(); await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);
    expect(limiter.state).toMatchObject({ active: 3, waiting: 2 });
    gates[0].release(); await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual([0, 1, 2, 3]); // first come, first served
    gates.forEach((g) => g.release()); await Promise.all(runs);
    expect(limiter.state).toEqual({ allowed: 3, active: 0, waiting: 0, background: 0, backgroundWaiting: 0 });
  });

  it('halves ONCE for a whole burst of 429s, never below the floor', () => {
    const c = clock(); const limiter = new AdaptiveLimiter(40, 4, 24, c.now);
    for (let i = 0; i < 8; i++) limiter.tooMany(); // eight 429s inside the same burst
    expect(limiter.state.allowed).toBe(12);
    c.advance(2000); limiter.tooMany(); expect(limiter.state.allowed).toBe(6);
    c.advance(2000); limiter.tooMany(); expect(limiter.state.allowed).toBe(4);
    c.advance(2000); limiter.tooMany(); expect(limiter.state.allowed).toBe(4);
  });

  it('does not grow while 429s are recent, then recovers quickly and stops at the ceiling', () => {
    const c = clock(); const limiter = new AdaptiveLimiter(40, 4, 24, c.now);
    limiter.tooMany(); // 12
    for (let i = 0; i < 20; i++) limiter.ok();
    expect(limiter.state.allowed).toBe(12); // still inside the 3 s pause
    c.advance(3500);
    for (let i = 0; i < 5; i++) limiter.ok(); expect(limiter.state.allowed).toBe(18);
    for (let i = 0; i < 5; i++) limiter.ok(); expect(limiter.state.allowed).toBe(27);
    for (let i = 0; i < 5; i++) limiter.ok(); expect(limiter.state.allowed).toBe(40);
    for (let i = 0; i < 50; i++) limiter.ok(); expect(limiter.state.allowed).toBe(40);
  });

  it('lets waiting calls in at once when the allowance grows', async () => {
    const c = clock(); const limiter = new AdaptiveLimiter(10, 1, 1, c.now);
    const g1 = gate(); const g2 = gate(); const started: number[] = [];
    const a = limiter.run(async () => { started.push(1); await g1.p; });
    const b = limiter.run(async () => { started.push(2); await g2.p; });
    await Promise.resolve(); expect(started).toEqual([1]);
    c.advance(5000); for (let i = 0; i < 5; i++) limiter.ok(); // 1 -> 2
    await Promise.resolve(); await Promise.resolve();
    expect(started).toEqual([1, 2]);
    g1.release(); g2.release(); await Promise.all([a, b]);
  });

  it('eases off by a quarter on a 5xx (once per burst), not by half', () => {
    const c = clock(); const limiter = new AdaptiveLimiter(64, 4, 32, c.now);
    for (let i = 0; i < 6; i++) limiter.strained();
    expect(limiter.state.allowed).toBe(24);
    c.advance(2000); limiter.tooMany(); expect(limiter.state.allowed).toBe(12);
  });

  it('background calls never take a slot a normal call is waiting for, and use at most half the allowance', async () => {
    const limiter = new AdaptiveLimiter(10, 1, 4);
    const started: string[] = []; const gates: Record<string, ReturnType<typeof gate>> = {};
    const go = (name: string, low: boolean) => { gates[name] = gate(); const fn = async () => { started.push(name); await gates[name].p; }; return low ? inBackground(() => limiter.run(fn)) : limiter.run(fn); };
    const runs = [go('b1', true), go('b2', true), go('b3', true)];
    await Promise.resolve(); await Promise.resolve();
    expect(started).toEqual(['b1', 'b2']); // half of 4
    runs.push(go('n1', false), go('n2', false), go('n3', false));
    await Promise.resolve(); await Promise.resolve();
    expect(started).toEqual(['b1', 'b2', 'n1', 'n2']); // full: n3 waits
    gates.b1.release(); await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(['b1', 'b2', 'n1', 'n2', 'n3']); // the freed slot goes to the waiting normal call, not to b3
    gates.n1.release(); await new Promise((r) => setTimeout(r, 0));
    expect(started.at(-1)).toBe('b3'); // nothing normal is waiting any more
    Object.values(gates).forEach((g) => g.release()); await Promise.all(runs);
    expect(limiter.state).toMatchObject({ active: 0, background: 0, backgroundWaiting: 0 });
  });

  it('spaces call starts to the per-second rate, halves it on a 429 and pauses everybody for Retry-After', async () => {
    const c = clock(); const slept: number[] = [];
    const sleep = async (ms: number) => { slept.push(ms); c.advance(ms); };
    const limiter = new AdaptiveLimiter(50, 4, 50, c.now, { start: 10, min: 1, max: 20 }, sleep);
    const starts: number[] = [];
    await Promise.all(Array.from({ length: 5 }, () => limiter.run(async () => { starts.push(c.now()); })));
    expect(slept).toEqual([100, 100, 100, 100]); // 10 per second: each call starts 100 ms after the previous one
    slept.length = 0;
    limiter.tooMany(2000);
    expect(limiter.state.perSecond).toBe(7); // the rate drops by 30% on a 429
    expect(limiter.waitMs()).toBe(2000); // nobody waiting yet: only the pause
    await limiter.run(async () => { starts.push(c.now()); });
    expect(slept[0]).toBe(2000); // waited for the pause first
    c.advance(4000); for (let i = 0; i < 5; i++) limiter.ok();
    expect(limiter.state.perSecond).toBe(8.4); // grows back by a fifth
  });

  it('never goes below the minimum rate and never above the maximum', () => {
    const c = clock(); const limiter = new AdaptiveLimiter(50, 4, 50, c.now, { start: 2, min: 1, max: 3 });
    for (let i = 0; i < 5; i++) { limiter.tooMany(); c.advance(2000); }
    expect(limiter.state.perSecond).toBe(1);
    c.advance(5000); for (let i = 0; i < 100; i++) limiter.ok();
    expect(limiter.state.perSecond).toBe(3);
  });

  it('when calls wait for their turn, the booking that started first goes first', async () => {
    const c = clock(); const limiter = new AdaptiveLimiter(50, 4, 50, c.now, { start: 10, min: 1, max: 20 }, async (ms) => { c.advance(ms); });
    const order: string[] = [];
    await Promise.all([[30, 'c'], [10, 'a'], [20, 'b'], [5, 'first']].map(([key, name]) => withPriority(key as number, () => limiter.run(async () => { order.push(name as string); }))));
    expect(order).toEqual(['c', 'first', 'a', 'b']); // 'c' arrived to an idle limiter and went at once; the rest by booking start
  });

  it('an aggregator with no known per-second limit learns one from its first 429 (70% of what was started in that second)', async () => {
    const c = clock(); const limiter = new AdaptiveLimiter(100, 4, 100, c.now, undefined, async (ms) => { c.advance(ms); });
    expect(limiter.state.perSecond).toBeUndefined();
    await Promise.all(Array.from({ length: 20 }, () => limiter.run(async () => {})));
    limiter.tooMany();
    expect(limiter.state.perSecond).toBe(14);
    c.advance(5000); for (let i = 0; i < 200; i++) limiter.ok();
    expect(limiter.state.perSecond).toBe(60); // grows back, never above 3x what was seen
  });
});
