import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { editedRow, failedRows, groupOrders, payloadOf, readRows } from '../lib/bulkOrders.mjs';
import { TEMPLATE_HEADERS } from '../lib/bulkTemplate.mjs';
import { kgToGrams, decimal, grams, addressLines } from '../backend/src/shared/orderValues.ts';

function parse(rows, bookType = 'xlsx') {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Orders');
  const bytes = XLSX.write(book, { type: 'array', bookType });
  return groupOrders(readRows(XLSX.read(bytes, { type: 'array' }), XLSX), []);
}

const headers = ['Order ID', 'Customer name', 'Phone', 'Address1', 'Address2', 'Pincode', 'Length cm', 'Width cm', 'Height cm'];
const row = ['A', 'Test Buyer', '9876543210', 'Near Market', 'Unit 7', '400002', 10, 10, 10];

test('140-row workbook with wide product columns, fractional kg and long address', () => {
  const data = Array.from({ length: 140 }, (_, i) => [...row, 1.005, 'Book', 3, 150, 'Pen', 2, 10]);
  data.forEach((r, i) => { r[0] = 'ORDER' + i; });
  data[139][3] = 'Garden Colony '.repeat(15) + 'Gate A';
  const orders = parse([[...headers, 'Weight (kg)', 'Product(1)', 'Quantity(1)', 'Per product price(1)', 'Product(2)', 'Quantity(2)', 'Per product price(2)'], ...data]);
  assert.equal(orders.length, 140);
  for (const o of orders) {
    assert.deepEqual(o.errors, []);
    const payload = payloadOf(o);
    assert.equal(payload.package.weightG, 1005);
    assert.equal(payload.items.length, 2);
    assert.ok(payload.items.every(i => Number.isInteger(i.weightG)));
  }
  const last = orders.at(-1);
  assert.equal(last.address + ' ' + last.address2, data[139][3] + ' Unit 7');
  const [retry] = parse([TEMPLATE_HEADERS, ...failedRows([{ ...last, failure: 'temporary' }])]);
  assert.deepEqual(retry.errors, []);
  assert.equal(retry.weightG, 1005);
  assert.equal(editedRow(retry, { weight: '500.5' }).weightG, 501);
});

test('long CSV totals before rounding and respects a parcel override', () => {
  const cols = [...headers, 'Product', 'Quantity', 'Weight (g)', 'Weight (kg)'];
  const [a, b] = parse([cols, [...row, 'Book', 3, 166.6, ''], ['B', ...row.slice(1), 'Socks', 2, 400, 1.0015]], 'csv');
  assert.deepEqual([...a.errors, ...b.errors], []);
  assert.equal(payloadOf(a).package.weightG, 500);
  assert.equal(payloadOf(b).package.weightG, 1002);
});

test('warehouse IDs in the spreadsheet stay attached to their respective orders', () => {
  const [first, second] = parse([
    [...headers, 'Warehouse ID', 'Product', 'Quantity', 'Unit price', 'Weight (g)'],
    [...row, 'WH000001', 'Book', 1, 150, 100],
    ['B', ...row.slice(1), 'WH000002', 'Pen', 1, 50, 100],
  ]);
  assert.equal(first.warehouseCode, 'WH000001');
  assert.equal(second.warehouseCode, 'WH000002');
});

test('boundaries reject invalid inputs without rounding excess weight into range', () => {
  for (const v of ['', '0x20', '2kg', '1,2', false, null, Infinity, -5, 500.0001]) assert.ok(Number.isNaN(kgToGrams(v)));
  assert.equal(grams(decimal('0.2')), 1);
  assert.equal(kgToGrams(500), 500000);
  assert.equal(addressLines('A '.repeat(210)), null);
});
