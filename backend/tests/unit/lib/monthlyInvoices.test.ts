import { describe, expect, it } from 'vitest';
import { previousMonth } from '../../../src/lib/monthlyInvoices.js';

describe('previousMonth (India calendar)', () => {
  it('on the 1st of January in India gives all of December', () => {
    expect(previousMonth(new Date('2026-12-31T19:00:00Z'))).toEqual({ start: '2026-12-01', end: '2026-12-31' }); // 00:30 on 1 Jan in India
  });
  it('late on the 31st in UTC terms is still the same India month', () => {
    expect(previousMonth(new Date('2026-12-31T18:00:00Z'))).toEqual({ start: '2026-11-01', end: '2026-11-30' }); // 23:30 on 31 Dec in India
  });
  it('handles February', () => {
    expect(previousMonth(new Date('2028-03-10T06:00:00Z'))).toEqual({ start: '2028-02-01', end: '2028-02-29' });
  });
});
