export function paiseToAmount(paise: number) {
  return Number((paise / 100).toFixed(2));
}

export type RateRow = {
  base_weight_g: number;
  base_price_paise: number;
  additional_weight_g: number;
  additional_price_paise: number;
  cod_fee_paise: number;
  fuel_surcharge_bps: number;
  cod_percent_bps?: number;
  rto_base_price_paise?: number | null;
  rto_additional_price_paise?: number | null;
};

export const GST_BPS = 1800; // 18% GST on freight and COD: added to every wallet debit for shipping (shipping_charge_paise stays the pre-GST taxable value)
/** GST on a pre-GST amount, rounded to the paisa. */
export const gstOn = (paise: number) => Math.round((paise * GST_BPS) / 10_000);

// Slab maths: the matched slab's base price covers base_weight_g, every started additional slab adds one
// additional price. COD is the greater of the flat fee and a percentage of the order value.
export function calculateRate(rate: RateRow, weightG: number, isCod: boolean, orderValuePaise = 0) {
  const extraWeight = Math.max(0, weightG - rate.base_weight_g);
  const extraSlabs = Math.ceil(extraWeight / rate.additional_weight_g);
  const extraWeightPaise = extraSlabs * rate.additional_price_paise;
  const transportPaise = rate.base_price_paise + extraWeightPaise;
  const fuelSurchargePaise = 0; // the rate card is the price: no hidden surcharge on top of it (client feedback 2026-10-24)
  const codPercentPaise = Math.round((orderValuePaise * (rate.cod_percent_bps ?? 0)) / 10_000);
  const codFeePaise = isCod ? Math.max(rate.cod_fee_paise, codPercentPaise) : 0;
  const totalPaise = transportPaise + fuelSurchargePaise + codFeePaise;
  const gstPaise = Math.round((totalPaise * GST_BPS) / 10_000);
  const rtoExtraWeightPaise = extraSlabs * (rate.rto_additional_price_paise ?? rate.additional_price_paise);
  const rtoTransportPaise = (rate.rto_base_price_paise ?? rate.base_price_paise) + rtoExtraWeightPaise;
  // An RTO parcel is billed the forward freight plus the RTO freight (then GST on the sum).
  const rtoPaise = transportPaise + rtoTransportPaise;
  const rtoGstPaise = Math.round((rtoPaise * GST_BPS) / 10_000);
  return { transportPaise, extraWeightPaise, rtoExtraWeightPaise, fuelSurchargePaise, codFeePaise, extraSlabs, totalPaise, gstPaise, totalWithGstPaise: totalPaise + gstPaise, rtoPaise, rtoGstPaise, rtoWithGstPaise: rtoPaise + rtoGstPaise };
}

/**
 * Price of a parcel under the rate row's own rule for heavier parcels (set per courier on the rate card):
 *  'step'  (default) one shipment, base + additional steps (calculateRate);
 *  'split' ships as parcels of at most the base weight, each charged on its own: 350 g on a 250 g base = a 250 g and a 100 g parcel = two base charges.
 * `parts` is how many shipments the order becomes. Order value (for COD %) is shared by weight, like the split itself.
 */
export function calculateRateForMode(rate: RateRow & { overweight_mode?: string | null }, weightG: number, isCod: boolean, orderValuePaise = 0) {
  if (rate.overweight_mode !== 'split' || !(weightG > rate.base_weight_g)) return { ...calculateRate(rate, weightG, isCod, orderValuePaise), parts: 1 };
  const n = Math.ceil(weightG / rate.base_weight_g);
  const weights = Array.from({ length: n }, (_, i) => (i < n - 1 ? rate.base_weight_g : weightG - rate.base_weight_g * (n - 1)));
  let left = orderValuePaise;
  const each = weights.map((w, i) => { const v = i === n - 1 ? left : Math.round((orderValuePaise * w) / weightG); left -= v; return calculateRate(rate, w, isCod, v); });
  const total = { ...each[0] } as Record<string, number>;
  for (const k of Object.keys(total)) total[k] = each.reduce((sum, x) => sum + (x as unknown as Record<string, number>)[k], 0);
  return { ...(total as unknown as ReturnType<typeof calculateRate>), parts: n };
}

// Couriers bill the greater of dead and volumetric weight. Volumetric kg is
// L×W×H (cm³) / 5000, which in grams works out to L×W×H (mm³) / 5000.
export const VOLUMETRIC_DIVISOR = 5000;

export function volumetricWeightG(lengthMm: number, widthMm: number, heightMm: number) {
  return Math.ceil((lengthMm * widthMm * heightMm) / VOLUMETRIC_DIVISOR);
}
