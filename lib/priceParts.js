const inr = (rupees) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(rupees);
// What a quote's total is made of; the pieces always add up to price.totalWithGst, the amount the wallet pays.
const kg = (g) => `${Number(g) / 1000} kg`;
// The freight is split into first weight + extra weight when the billed weight is over the card's first weight, so the seller sees why a light parcel in a big box costs more.
export const priceParts = (p) => {
  const steps = p.additionalSlabs > 0 && p.extraWeight > 0 && p.additionalWeightG
    ? [`Freight ${inr(p.freight - p.extraWeight)} (first ${kg(p.baseWeightG)})`, `${inr(p.extraWeight)} extra weight (${p.additionalSlabs} × ${kg(p.additionalWeightG)})`]
    : [`Freight ${inr(p.freight)}`];
  return [...steps, p.codFee ? `COD fee ${inr(p.codFee)}` : '', `GST 18% ${inr(p.gst)}`].filter(Boolean).join(' + ');
};
