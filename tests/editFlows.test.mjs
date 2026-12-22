// Focused tests for the two edit-save flows added for failed orders:
//  1) Bulk upload: Edit a "Not saved" row -> Save & Create creates it in one click
//     (LiveBulkOrderImport.saveEditOrder re-runs validate() over the edited row).
//  2) Track > Channel orders: Edit a failed order -> details PATCHed, then a courier
//     is assigned (LiveTrack onSaved -> assignInBatches). The PATCH body shape is
//     the one lib/failedOrders.toPatch builds (the Excel path) and OrderEditDialog sends.
// validate() lives inside the component (not exported), so it is copied here and
// asserted against the component source below: if the component changes, this
// test fails loudly instead of testing a stale copy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diagnose, toPatch } from '../lib/failedOrders.js';
import { summarizeBulk, applyAssignmentResults } from '../lib/bulkOutcome.js';

const MAX_PRODUCTS_PER_ORDER = 5;
const toPaise = (value) => Math.round((Number(value) || 0) * 100);

function validate(order) {
  const errors = [];
  const rawPayment = (order.paymentMode || '').toLowerCase().trim();
  const paymentMode = rawPayment === 'cod' ? 'cod' : 'prepaid';
  const phone = (order.phone || '').replace(/\D/g, '').slice(-10);
  const alternatePhone = (order.alternatePhone || '').replace(/\D/g, '').slice(-10);
  if (!order.orderNumber) errors.push('Order number is required');
  if (order.clash) errors.push(order.clash);
  if (rawPayment && !['cod', 'prepaid', 'pp', 'pre-paid', 'pre paid'].includes(rawPayment)) errors.push('Payment type must be COD or Prepaid');
  if (!order.customerName || order.customerName.length < 2) errors.push('Customer name is required');
  if (!/^[6-9]\d{9}$/.test(phone)) errors.push('Enter a valid 10-digit phone');
  if (alternatePhone && !/^[6-9]\d{9}$/.test(alternatePhone)) errors.push('Alternate phone must be a 10-digit number');
  if (!order.address || order.address.length < 3) errors.push('Address is required');
  if (!/^\d{6}$/.test(order.pincode || '')) errors.push('Enter a 6-digit pincode');
  if (order.items.length > MAX_PRODUCTS_PER_ORDER) errors.push(`An order can have at most ${MAX_PRODUCTS_PER_ORDER} products, but this order number has ${order.items.length} product rows. Split it into separate orders`);
  order.items.forEach((item) => {
    const at = order.items.length > 1 ? ` (row ${item.line})` : '';
    if (!item.name || item.name.length < 2) errors.push(`Product name or a saved SKU is required${at}`);
    if (!(item.quantity > 0 && Number.isInteger(item.quantity))) errors.push(`Quantity must be a whole number${at}`);
    if (item.hsn && !/^\d{4,8}$/.test(item.hsn)) errors.push(`HSN must be 4–8 digits${at}`);
    if (item.totalPrice !== undefined && item.totalPrice !== '' && Math.abs(item.quantity * (item.pricePaise / 100) - Number(item.totalPrice)) > 0.01) errors.push(`Total price does not match quantity × unit price${at}`);
  });
  const weightG = order.items.reduce((sum, item) => sum + item.quantity * item.weight, 0);
  if (!(weightG > 0)) errors.push('Weight (g) is required');
  const dims = [order.length, order.width, order.height].map((v) => Math.round((Number(v) || 0) * 10));
  const dimCount = dims.filter((d) => d > 0).length;
  if (dimCount !== 3) errors.push('Length, breadth and height (cm) are required');
  const subtotal = order.items.reduce((sum, item) => sum + item.quantity * item.pricePaise, 0);
  const codAmountPaise = paymentMode === 'cod' ? (order.codAmount ? toPaise(order.codAmount) : subtotal) : 0;
  if (paymentMode === 'cod' && !(codAmountPaise > 0)) errors.push('COD orders need a value to collect');
  if (paymentMode === 'cod' && codAmountPaise > subtotal) errors.push('COD amount cannot exceed the order value');
  return { ...order, phone, alternatePhone, paymentMode, codAmountPaise, subtotal, weightG, dims: dimCount === 3 ? dims : null, errors, quote: null };
}

// ---- the copy above must match the component, or this whole file is testing fiction ----
test('validate() copy matches LiveBulkOrderImport.jsx', () => {
  const src = readFileSync(new URL('../components/LiveBulkOrderImport.jsx', import.meta.url), 'utf8');
  // The component splits its signature across lines differently; compare the body markers that matter.
  for (const marker of [
    "if (!/^[6-9]\\d{9}$/.test(phone)) errors.push('Enter a valid 10-digit phone')",
    "if (!(weightG > 0)) errors.push('Weight (g) is required')",
    "if (dimCount !== 3) errors.push('Length, breadth and height (cm) are required')",
    "errors.push('COD amount cannot exceed the order value')",
    'dims: dimCount === 3 ? dims : null',
  ]) assert.ok(src.includes(marker), `component no longer contains: ${marker}`);
});

// The exact merge saveEditOrder performs (LiveBulkOrderImport): form over row, edited weight into item 0, re-validate.
function editedRow(row, editForm) {
  const base = { ...row, ...editForm };
  const items = (base.items || []).map((item, i) => (i === 0 ? { ...item, weight: Number(editForm.weight) || 0 } : item));
  return validate({ ...base, items, warehouseId: row.warehouseId, whCode: row.whCode, warehouseCode: row.warehouseCode });
}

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
  assert.ok(fixed.errors.includes('Length, breadth and height (cm) are required'));
  assert.equal(fixed.dims, null); // nothing half sent to the API
});

// ---- Track > Channel orders: diagnose() finds the problems, toPatch() builds the save body ----
const failedTrackRow = {
  nexgo_order_id: 'NX2512001', order_number: '#LN5236', customer_name: 'Moiz', customer_phone: '123',
  customer_address1: 'H-9, katehar', customer_address2: '', customer_landmark: '', customer_city: 'Hyderabad',
  customer_state: 'TS', customer_pincode: '500042', total_weight_g: 500, package_length_mm: 80, package_width_mm: 90,
  package_height_mm: 90, payment_mode: 'prepaid', cod_amount_paise: 0, state: 'failed',
};

test('Track Channel orders: diagnose() flags exactly the broken fields', () => {
  assert.deepEqual(diagnose(failedTrackRow), ['Mobile number is not valid (10 digits starting 6-9)']);
  const worse = { ...failedTrackRow, customer_phone: '', customer_address1: '', customer_pincode: '12', total_weight_g: 0, package_length_mm: 0 };
  const problems = diagnose(worse);
  for (const p of ['Mobile number is not valid (10 digits starting 6-9)', 'Address is missing', 'Pincode is not valid (6 digits)', 'Weight is missing', 'Length, breadth and height are missing'])
    assert.ok(problems.includes(p), `missing problem: ${p}`);
  assert.deepEqual(diagnose({ ...failedTrackRow, customer_phone: '6299465589' }), []); // fixed row = assignable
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
  assert.ok(!src.includes("'var(--nx-accent)'"), 'the undefined accent variable must not come back');
  assert.ok(src.includes('var(--nx-brand-grad)'));
  assert.ok(src.includes("/v1/orders/bulk"), 'edit-save creates via the bulk API');
});

test('wiring: Track Channel orders rows have Edit, save assigns a courier, no dead Fix order button', () => {
  const src = readFileSync(new URL('../components/LiveTrack.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes("r.state === 'failed' && <Btn small primary"), 'failed rows get the Edit button');
  assert.ok(src.includes('const { results } = await assignInBatches([id]);'), 'saving a fixed order assigns a courier');
  assert.ok(!src.includes('>Fix order<'), 'the old tab-jump button is gone');
  assert.ok(src.includes('onEdit={setEditOrder}'), 'detail panel Edit opens the same dialog');
});

test('wiring: OrderEditDialog validates with toPatch and saves via PATCH, errors inline (no native alert)', () => {
  const src = readFileSync(new URL('../components/OrderEditDialog.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes('toPatch(v)'));
  assert.ok(!src.includes('alert('));
  assert.ok(src.includes("method: 'PATCH'"), 'saves via PATCH /v1/orders/:id/details');
});
