import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// showToast only stores the message; <Toast /> draws it. Admin pages had no <Toast />, so every admin success and error was invisible
// (Assign courier & rates looked like "Save does nothing" when a price was missing).
test('both page frames draw toast messages', () => {
  for (const shell of ['components/AppShell.jsx', 'components/AdminShell.jsx']) {
    assert.match(readFileSync(new URL(`../${shell}`, import.meta.url), 'utf8'), /<Toast \/>/, `${shell} must render <Toast />`);
  }
});
