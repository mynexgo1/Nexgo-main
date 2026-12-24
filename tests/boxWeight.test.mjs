import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxLooksWrong, boxNote, volumetricG } from '../lib/boxWeight.js';

test('a 30x25x5 cm box bills 0.75 kg and is flagged for a 150 g parcel', () => {
  assert.equal(volumetricG(300, 250, 50), 750);
  assert.equal(boxLooksWrong(150, 750), true);
  assert.equal(boxLooksWrong(150, 100), false);
  assert.equal(boxLooksWrong(300, 750), false); // 2.5x: plausible
});

test('the chooser note names the box, the billed weight and the real-weight price', () => {
  assert.equal(boxNote({ deadG: 150, billedG: 750, lengthMm: 300, widthMm: 250, heightMm: 50, cheapestAtDead: 60.18 }),
    'The box (30×25×5 cm) bills this parcel as 0.75 kg. At its real weight (0.15 kg) it would cost from ₹60.18. If the box size is wrong, edit the order before booking.');
  assert.equal(boxNote({ deadG: 250, billedG: 250 }), '');
});
