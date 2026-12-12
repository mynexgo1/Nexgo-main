import { describe, expect, it } from 'vitest';
import { calculateRate, calculateRateForMode } from '../../../src/lib/money.js';

describe('a 350 g parcel on a 250 g + 250 g rate is charged for two steps, on every courier', () => {
  const rate = { base_weight_g: 250, base_price_paise: 6000, additional_weight_g: 250, additional_price_paise: 5000, cod_fee_paise: 0, fuel_surcharge_bps: 0, cod_percent_bps: 0, rto_base_price_paise: null, rto_additional_price_paise: null };
  it('adds one extra step of 250 g', () => {
    const p = calculateRate(rate, 350, false);
    expect(p.extraSlabs).toBe(1);
    expect(p.transportPaise).toBe(11000);
  });
  it('charges only the base for 250 g or less', () => {
    expect(calculateRate(rate, 250, false).transportPaise).toBe(6000);
    expect(calculateRate(rate, 180, false).extraSlabs).toBe(0);
  });
  it.each([[1, 0], [250, 0], [251, 1], [350, 1], [500, 1], [501, 2], [1000, 3], [2600, 10], [20000, 79]])('%i g is %i extra step(s) of 250 g', (g, steps) => {
    const p = calculateRate(rate, g, false);
    expect(p.extraSlabs).toBe(steps);
    expect(p.transportPaise).toBe(6000 + steps * 5000);
  });
  it('works with other step sizes too (500 g base, 500 g step)', () => {
    const r = { ...rate, base_weight_g: 500, additional_weight_g: 500 };
    expect(calculateRate(r, 500, false).extraSlabs).toBe(0);
    expect(calculateRate(r, 501, false).extraSlabs).toBe(1);
    expect(calculateRate(r, 1750, false).extraSlabs).toBe(3);
  });
});

describe("a courier whose rate card says 'split' ships heavier parcels in parts of the base weight", () => {
  const rate = { base_weight_g: 250, base_price_paise: 4490, additional_weight_g: 250, additional_price_paise: 4490, cod_fee_paise: 0, fuel_surcharge_bps: 0, cod_percent_bps: 0, rto_base_price_paise: null, rto_additional_price_paise: null };
  it('350 g = a 250 g and a 100 g parcel = two base charges', () => {
    const p = calculateRateForMode({ ...rate, overweight_mode: 'split' }, 350, false);
    expect(p.parts).toBe(2); expect(p.transportPaise).toBe(8980);
  });
  it('600 g = three parcels, and 250 g or less stays one parcel', () => {
    expect(calculateRateForMode({ ...rate, overweight_mode: 'split' }, 600, false).parts).toBe(3);
    expect(calculateRateForMode({ ...rate, overweight_mode: 'split' }, 250, false)).toMatchObject({ parts: 1, transportPaise: 4490 });
  });
  it("'step' (the default) is one parcel charged base + steps, exactly as before", () => {
    const p = calculateRateForMode({ ...rate, overweight_mode: 'step' }, 350, false);
    expect(p.parts).toBe(1); expect(p.transportPaise).toBe(calculateRate(rate, 350, false).transportPaise);
    expect(calculateRateForMode(rate, 350, false).parts).toBe(1);
  });
  it('COD is charged per part', () => {
    const r = { ...rate, cod_fee_paise: 3000, overweight_mode: 'split' };
    expect(calculateRateForMode(r, 350, true, 50000).codFeePaise).toBe(6000);
  });
});
