// Focused tests for the two edit-save flows added for failed orders:
//  1) Bulk upload: Edit a "Not saved" row -> Save & Create creates it in one click
//     (LiveBulkOrderImport.saveEditOrder re-runs validate() over the edited row).
//  2) Track > Ready to ship, "Fix now": Edit the order -> details PATCHed; the seller
//     books it later (saving never assigns a courier). The PATCH body shape is
//     the one lib/failedOrders.toPatch builds (the Excel path) and OrderEditDialog sends.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diagnose, failedSheet, toPatch } from '../lib/failedOrders.js';
import { summarizeBulk, applyAssignmentResults } from '../lib/bulkOutcome.js';

import { validate, editedRow, payloadOf } from '../lib/bulkOrders.mjs';

const failedBulkRow = {
  orderNumber: '#LN5274', customerName: 'Krrish', phone: '6299465589', alternatePhone: '', email: '', companyName: '',
  address: 'Sas nagar Mohali jlp|Sector 82 151b', address2: '', landmark: '', city: 'SAS NAGAR', state: 'PB', pincode: '140308',
  length: '10', width: '10', height: '10', paymentMode: 'prepaid', codAmount: '',
  items: [{ sku: 'CUSTOM', name: 'Test Product', hsn: '', quantity: 1, pricePaise: 99900, weight: 0, line: 19 }],
  warehouseId: 'w1', whCode: 'WH000004', lines: [19],
};
const goodForm = { customerName: 'Krrish', phone: '6299465589', alternatePhone: '', address: 'Sas nagar Mohali jlp|Sector 82 151b', address2: '', landmark: '', city: 'SAS NAGAR', state: 'PB', pincode: '140308', weight: '500', length: '10', width: '10', height: '10', paymentMode: 'prepaid', codAmount: '' };

test('bulk edit-save: fixing the weight of a failed row validates clean', () => {
  const before = validate(failedBulkRow);
  assert.deepEqual(before.errors, ['Weight (g) is required']); // why the upload left it "Not saved"
  const fixed = editedRow(failedBulkRow, goodForm);
  assert.deepEqual(fixed.errors, []);
  assert.equal(fixed.weightG, 500); // package weight sendable to POST /v1/orders/bulk
  assert.deepEqual(fixed.dims, [100, 100, 100]); // cm -> mm
  assert.equal(fixed.items[0].weight, 500); // item weight, also sent
  assert.equal(fixed.codAmountPaise, 0);
  assert.equal(fixed.warehouseId, 'w1'); // warehouse survives the edit (booking needs it)
});

test('bulk edit-save: repair a missing number and warehouse without changing another row', () => {
  const missing = { ...failedBulkRow, orderNumber: '', warehouseId: '' };
  const orders = [missing, failedBulkRow];
  const invalid = editedRow(missing, goodForm, orders);
  assert.ok(invalid.errors.includes('Order number is required'));
  assert.ok(invalid.errors.includes('Select a pickup warehouse.'));
  const form = { ...goodForm, warehouseId: 'w2', orderNumber: ' #LN5274 ' };
  assert.match(editedRow(missing, form, orders).errors.join(' '), /already in the upload/);
  const fixed = editedRow(missing, { ...form, orderNumber: ' #LN5275 ' }, orders);
  assert.deepEqual(fixed.errors, []);
  const payload = payloadOf(fixed);
  assert.equal(payload.orderNumber, '#LN5275');
  assert.equal(payload.warehouseId, 'w2');
  assert.equal(orders[0].orderNumber, '');
});

test('bulk edit-save: an invalid phone still blocks creation with the reason shown', () => {
  const fixed = editedRow(failedBulkRow, { ...goodForm, phone: '12345' });
  assert.ok(fixed.errors.includes('Enter a valid 10-digit phone'));
});

test('bulk edit-save: COD amount above order value is refused; blank COD means collect order value', () => {
  const over = editedRow(failedBulkRow, { ...goodForm, paymentMode: 'cod', codAmount: '2000' }); // subtotal is ₹999
  assert.ok(over.errors.includes('COD amount cannot exceed the order value'));
  const blank = editedRow(failedBulkRow, { ...goodForm, paymentMode: 'cod', codAmount: '' });
  assert.deepEqual(blank.errors, []);
  assert.equal(blank.codAmountPaise, 99900);
});

test('bulk edit-save: missing size blocks with its reason', () => {
  const fixed = editedRow(failedBulkRow, { ...goodForm, length: '', width: '', height: '' });
  assert.ok(fixed.errors.includes('Length, breadth and height must each be 1 to 500 cm'));
  assert.equal(fixed.dims, null); // nothing half sent to the API
});

// ---- Track > Ready to ship, "Fix now": diagnose() finds the problems, toPatch() builds the save body ----
const failedTrackRow = {
  nexgo_order_id: 'NX2512001', order_number: '#LN5236', customer_name: 'Moiz', customer_phone: '123',
  customer_address1: 'H-9, katehar', customer_address2: '', customer_landmark: '', customer_city: 'Hyderabad',
  customer_state: 'TS', customer_pincode: '500042', total_weight_g: 500, package_length_mm: 80, package_width_mm: 90,
  package_height_mm: 90, payment_mode: 'prepaid', cod_amount_paise: 0, state: 'failed',
};

test('Track Fix now: diagnose() flags exactly the broken fields', () => {
  assert.deepEqual(diagnose(failedTrackRow), ['Mobile number is not valid (10 digits starting 6-9)']);
  const worse = { ...failedTrackRow, customer_phone: '', customer_address1: '', customer_pincode: '12', total_weight_g: 0, package_length_mm: 0 };
  const problems = diagnose(worse);
  for (const p of ['Mobile number is not valid (10 digits starting 6-9)', 'Address is missing', 'Pincode is not valid (6 digits)', 'Weight is missing', 'Length, breadth and height are missing'])
    assert.ok(problems.includes(p), `missing problem: ${p}`);
  assert.deepEqual(diagnose({ ...failedTrackRow, customer_phone: '6299465589' }), []); // fixed row = bookable
  const notSent = { ...failedTrackRow, customer_phone: '6299465589', customer_address1: 'Address missing', customer_city: 'Unknown', customer_state: 'Unknown', customer_pincode: '000000' }; // as a store import saves it
  assert.equal(diagnose(notSent).length, 4);
  assert.deepEqual(failedSheet([notSent])[1].slice(4, 10), ['', '', '', '', '', '']); // empty cells to fill in, not made-up values
});

test('Track edit-save: toPatch() builds the PATCH body with mm dims and paise COD', () => {
  const { errors, body } = toPatch({
    customerName: 'Moiz', phone: '6299465589', address1: 'H-9, katehar', address2: '', landmark: '', city: 'Hyderabad',
    state: 'TS', pincode: '500042', weightG: '500', length: '8', width: '9', height: '9', paymentMode: 'COD', codAmount: '999',
  });
  assert.deepEqual(errors, []);
  assert.equal(body.customer.phone, '6299465589');
  assert.equal(body.paymentMode, 'cod');
  assert.equal(body.codAmountPaise, 99900);
  assert.deepEqual(body.package, { weightG: 500, lengthMm: 80, widthMm: 90, heightMm: 90 });
});

test('Track edit-save: toPatch() refuses an order that is still invalid', () => {
  const { errors, body } = toPatch({ customerName: 'M', phone: '123', address1: '', city: '', state: '', pincode: '12', weightG: '0', length: '', width: '', height: '', paymentMode: 'cod', codAmount: '' });
  assert.ok(errors.length >= 5);
  assert.equal(body, undefined);
});

// ---- after save: the row must leave "Not saved" (bulkOutcome state machine) ----
test('a created row counts as saved, not failed (bulk list settles)', () => {
  const rows = [
    { orderNumber: '#LN5274', created: true, existing: false, errors: [] }, // edit-saved + created
    { orderNumber: '#LN5275', created: false, errors: ['Weight (g) is required'] }, // still broken
  ];
  const s = summarizeBulk(rows);
  assert.equal(s.created, 1);
  assert.equal(s.failed, 1);
  // the failed list filter used by the page (isFailed in the component)
  const isFailed = (o) => !o.created && !!(o.errors.length || o.failure);
  assert.deepEqual(rows.filter(isFailed).map((o) => o.orderNumber), ['#LN5275']);
});

test('after edit-save + assign, a booked row reports its AWB; a refused one stays saved-but-unassigned', () => {
  const outcome = new Map([['#LN5274', { created: true, orderId: 'o1' }]]);
  const booked = applyAssignmentResults(outcome, ['o1'], [{ orderId: 'o1', ok: true, awb: 'AWB123', courier: 'Delhivery' }]);
  assert.deepEqual(booked.get('#LN5274'), { created: true, orderId: 'o1', courier: 'Delhivery', awb: 'AWB123' });
  const refused = applyAssignmentResults(outcome, ['o1'], [{ orderId: 'o1', ok: false, error: 'No courier serves 140308' }]);
  const r = refused.get('#LN5274');
  assert.equal(r.created, true); // order saved...
  assert.equal(r.unassigned, true); // ...but no courier: goes to Track > Ready to ship, never silently lost
  assert.match(r.failure, /No courier serves 140308/);
});

// ---- wiring: the buttons and the always-visible save affordances actually exist ----
test('wiring: bulk modal has a visible Save & Create button and a definite height', () => {
  const src = readFileSync(new URL('../components/LiveBulkOrderImport.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes("'Save & Create Order'"));
  assert.ok(src.includes("height: 'min(90vh, 640px)'"), 'modal must have a definite height so the footer stays on screen');
  assert.ok(!src.includes('aria-label="Pickup warehouse for bulk upload"'), 'bulk upload has no page-level warehouse selector');
  assert.ok(src.includes('warehouseId: warehouse.id'), 'every imported order uses the default active warehouse');
  assert.ok(!src.includes('pickWarehouse('), 'warehouse IDs from the sheet are ignored');
  assert.ok(!src.includes("'var(--nx-accent)'"), 'the undefined accent variable must not come back');
  assert.ok(src.includes('var(--nx-brand-grad)'));
  assert.ok(src.includes('await createOrders([fixed], updated)'), 'corrected orders use the full creation and assignment path');
  assert.ok(src.includes('await assignInBatches('));
  assert.equal(src.match(/apiFetchPatient\('\/v1\/orders\/bulk'/g)?.length, 1, 'only one submission path');
});

test('Track multi-order assignment chooses a warehouse before courier mode and applies it before queuing', () => {
  const src = readFileSync(new URL('../components/CourierChooser.jsx', import.meta.url), 'utf8');
  const many = src.slice(src.indexOf('function ManyOrders'), src.indexOf('// `orders` ='));
  const warehouseAt = many.indexOf('aria-label="Pickup warehouse for selected orders"');
  const modeAt = many.indexOf("row('auto'");
  const changeAt = many.indexOf("apiFetch('/v1/orders/warehouse/bulk'");
  const assignAt = many.indexOf('await assignCouriers(orderIds');
  assert.ok(warehouseAt >= 0 && warehouseAt < modeAt, 'warehouse selection appears above courier-assignment choices');
  assert.ok(changeAt >= 0 && changeAt < assignAt, 'the selected warehouse is saved before assignment starts');
});

test('wiring: orders to fix are in Ready to ship with Edit, and saving never books a courier', () => {
  const src = readFileSync(new URL('../components/LiveTrack.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes("{ label: 'Edit order', onClick: () => setEditOrder(r), disabled: !isUnassigned(r)"), 'rows without a courier (failed included) get Edit order in the row menu');
  assert.ok(!src.includes('assignInBatches'), 'neither the dialog nor the corrected file books');
  assert.ok(!src.includes('Needs Fixing'), 'the tab is gone');
  assert.match(src, /r\.state === 'failed' && <Reason tone=\{T\.RED\} label="Fix now"/);
  assert.ok(!src.includes('>Fix order<'), 'the old tab-jump button is gone');
  assert.ok(src.includes('onEdit={setEditOrder}'), 'detail panel Edit opens the same dialog');
});

test('wiring: OrderEditDialog validates with toPatch and saves via PATCH, errors inline (no native alert)', () => {
  const src = readFileSync(new URL('../components/OrderEditDialog.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes('toPatch(v)'));
  assert.ok(!src.includes('alert('));
  assert.ok(src.includes("method: 'PATCH'"), 'saves via PATCH /v1/orders/:id/details');
});

test('Edit order: the e-way bill is sent only from the dialog, 12 digits or empty (= remove)', () => {
  const row = { customerName: 'Moiz', phone: '6299465589', address1: 'H-9, katehar', city: 'Hyderabad', state: 'TS', pincode: '500042', weightG: '500', length: '8', width: '9', height: '9', paymentMode: 'prepaid' };
  assert.equal('ewayBillNumber' in toPatch(row).body, false); // the sheet re-upload never touches it
  assert.equal(toPatch({ ...row, ewayBill: '1234 5678 9012' }).body.ewayBillNumber, '123456789012');
  assert.equal(toPatch({ ...row, ewayBill: '' }).body.ewayBillNumber, '');
  assert.deepEqual(toPatch({ ...row, ewayBill: '12345' }).errors, ['E-way bill number must be 12 digits']);
});
