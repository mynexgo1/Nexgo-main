// The box size, not the real weight, can set the price: couriers bill max(real weight, L×W×H / 5000). A box far heavier than its
// contents is usually a wrong size (a copied example row, a default), and the seller pays for weight that is not there.
export const BOX_SUSPECT_RATIO = 3;
// Same rounding as backend lib/money.ts volumetricWeightG.
export const volumetricG = (lengthMm, widthMm, heightMm) => (lengthMm > 0 && widthMm > 0 && heightMm > 0 ? Math.ceil((lengthMm * widthMm * heightMm) / 5000) : 0);
export const boxLooksWrong = (deadG, volG) => Number(deadG) > 0 && Number(volG) > Number(deadG) * BOX_SUSPECT_RATIO;
const kg = (g) => `${(Number(g) / 1000).toFixed(2)} kg`;
const inr = (r) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(r || 0));
const cm = (mm) => Math.round(Number(mm) / 10);

export const FIX_BEFORE_BOOKING = 'If the box size is wrong, edit the order before booking.';
export const FIX_IN_FORM = 'If the parcel goes in a smaller box, enter that size.';

// One sentence, or '' when the real weight already sets the price.
export function boxNote({ deadG, billedG, lengthMm, widthMm, heightMm, cheapestAtDead, fix = FIX_BEFORE_BOOKING }) {
  if (!(Number(billedG) > Number(deadG))) return '';
  const box = lengthMm && widthMm && heightMm ? `The box (${cm(lengthMm)}×${cm(widthMm)}×${cm(heightMm)} cm)` : 'The box size';
  const at = cheapestAtDead ? ` At its real weight (${kg(deadG)}) it would cost from ${inr(cheapestAtDead)}.` : ` Its real weight is ${kg(deadG)}.`;
  return `${box} bills this parcel as ${kg(billedG)}.${at} ${fix}`;
}

// Cheapest real-weight price in a quote answer (quotes[].deadWeightTotalWithGst), or null.
export const cheapestAtRealWeight = (quotes) => { const v = (quotes || []).map((q) => q.deadWeightTotalWithGst).filter((x) => x != null); return v.length ? Math.min(...v) : null; };
