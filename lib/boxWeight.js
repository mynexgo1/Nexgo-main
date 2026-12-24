// The box size, not the real weight, sets the price: billed weight = max(real, L×W×H / 5000). A box far heavier than its contents is usually a wrong size.
export const BOX_SUSPECT_RATIO = 3;
export const volumetricG = (lengthMm, widthMm, heightMm) => (lengthMm && widthMm && heightMm ? Math.round((lengthMm * widthMm * heightMm) / 5000) : 0);
export const boxLooksWrong = (deadG, volG) => Number(deadG) > 0 && Number(volG) > Number(deadG) * BOX_SUSPECT_RATIO;
const kg = (g) => `${(Number(g) / 1000).toFixed(2)} kg`;
const inr = (r) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(r || 0));
const cm = (mm) => Math.round(Number(mm) / 10);

// One sentence for the courier chooser, or '' when the real weight already sets the price.
export function boxNote({ deadG, billedG, lengthMm, widthMm, heightMm, cheapestAtDead }) {
  if (!(Number(billedG) > Number(deadG))) return '';
  const box = lengthMm && widthMm && heightMm ? `The box (${cm(lengthMm)}×${cm(widthMm)}×${cm(heightMm)} cm)` : 'The box size';
  const at = cheapestAtDead ? ` At its real weight (${kg(deadG)}) it would cost from ${inr(cheapestAtDead)}.` : '';
  return `${box} bills this parcel as ${kg(billedG)}.${at} If the box size is wrong, edit the order before booking.`;
}
