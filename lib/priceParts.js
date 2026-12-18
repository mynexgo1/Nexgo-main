const inr = (rupees) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(rupees);
// What a quote's total is made of; the pieces always add up to price.totalWithGst, the amount the wallet pays.
export const priceParts = (p) => [`Freight ${inr(p.freight)}`, p.codFee ? `COD fee ${inr(p.codFee)}` : '', `GST 18% ${inr(p.gst)}`].filter(Boolean).join(' + ');
