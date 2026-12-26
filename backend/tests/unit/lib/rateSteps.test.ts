import { describe, expect, it } from 'vitest';
import { calculateRate } from '../../../src/lib/money.js';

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

it('a 750 g COD parcel on a 250 g base is one charge: base + steps, ONE COD fee, 18% GST once on the sum', () => {
  const p = calculateRate({ base_weight_g: 250, base_price_paise: 5100, additional_weight_g: 500, additional_price_paise: 4500, cod_fee_paise: 3000, fuel_surcharge_bps: 0, cod_percent_bps: 0 }, 750, true, 35000);
  expect(p).toMatchObject({ transportPaise: 9600, codFeePaise: 3000, totalPaise: 12600, gstPaise: 2268, totalWithGstPaise: 14868 });
});
