// Pure functions shared by the browser and the API. Never import server dependencies here.
export const MAX_WEIGHT_G = 500_000;
export const QUOTE_MAX_G = 50_000;
export const WEIGHT_ERROR = 'Enter a positive parcel weight up to 500 kg (500000 g).';
export const ADDRESS_ERROR = 'Shorten the delivery address to two lines of up to 200 characters each. Use Landmark for directions.';

// Parse spreadsheet/form cells without interpreting blanks, booleans, hex or unit suffixes as numbers.
export function decimal(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value !== 'string' || !/^\+?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())) return NaN;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

// The database, price slabs and courier adapters use whole grams. Round the full
// parcel once, independently of the rounded per-unit weights saved on its lines.
export function grams(value: number, max = MAX_WEIGHT_G): number {
  // Allow only machine noise at a boundary (e.g. 1.0015 kg * 1000).
  const noise = Number.EPSILON * value * 4;
  if (!Number.isFinite(value) || value < 0 || value > max + noise) return NaN;
  return value === 0 ? 0 : Math.max(1, Math.round(value + noise));
}

export function kgToGrams(value: unknown, max = MAX_WEIGHT_G): number {
  return grams(decimal(value) * 1000, max);
}

export function itemTotalG(items: { quantity: number; weightG: number }[]): number {
  return grams(items.reduce((sum, i) => sum + i.quantity * i.weightG, 0));
}

export function dimensionsMm(values: unknown[]): number[] {
  return values.map((value) => {
    const cm = decimal(value);
    return cm >= 1 && cm <= 500 ? Math.round(cm * 10) : NaN;
  });
}

// Keep an existing split when possible. Never discard line 2, split a word
// or cut an address off at the limit. A null result requires a correction.
export function addressLines(first: string, second = '', limit = 200) {
  const a = first.trim();
  const b = second.trim();
  if (a.length <= limit && b.length <= limit) return { addressLine1: a, addressLine2: b || undefined };
  const full = [a, b].filter(Boolean).join(' ').replace(/\s+/g, ' ');
  if (full.length <= limit) return { addressLine1: full, addressLine2: undefined };
  const cut = full.lastIndexOf(' ', limit);
  if (cut < 3 || full.length - cut - 1 > limit) return null;
  return { addressLine1: full.slice(0, cut), addressLine2: full.slice(cut + 1) };
}

// What a store import writes when the shop did not send a detail (lib/shopify.ts). It fills the column but is not a real value, so it counts as missing.
export const NOT_SENT = { addressLine1: 'Address missing', city: 'Unknown', state: 'Unknown', pincode: '000000' };
export function given(field: keyof typeof NOT_SENT, value: string | null | undefined): string {
  const v = (value ?? '').trim();
  return v.toLowerCase() === NOT_SENT[field].toLowerCase() ? '' : v;
}
