import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceParts } from '../lib/priceParts.js';

// ##VC1253 from the client: 0.15 kg in a 30x25x5 cm box = 0.75 kg billed; card ₹51 first 0.25 kg + ₹51 per extra 0.25 kg.
test('a parcel over the first weight shows the extra-weight part of the freight', () => {
  const line = priceParts({ freight: 153, extraWeight: 102, additionalSlabs: 2, baseWeightG: 250, additionalWeightG: 250, codFee: 0, gst: 27.54 });
  assert.match(line, /Freight ₹51\.00 \(first 0\.25 kg\)/);
  assert.match(line, /₹102\.00 extra weight \(2 × 0\.25 kg\)/);
  assert.match(line, /GST 18% ₹27\.54/);
});

test('a parcel within the first weight shows the freight alone, with the COD fee', () => {
  assert.equal(priceParts({ freight: 25, extraWeight: 0, additionalSlabs: 0, baseWeightG: 250, additionalWeightG: 250, codFee: 26, gst: 9.18 }), 'Freight ₹25.00 + COD fee ₹26.00 + GST 18% ₹9.18');
});
