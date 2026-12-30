import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as theme from '../lib/theme.js';

// showToast only stores the message; <Toast /> draws it. Admin pages had no <Toast />, so every admin success and error was invisible
// (Assign courier & rates looked like "Save does nothing" when a price was missing).
test('both page frames draw toast messages', () => {
  for (const shell of ['components/AppShell.jsx', 'components/AdminShell.jsx']) {
    assert.match(readFileSync(new URL(`../${shell}`, import.meta.url), 'utf8'), /<Toast \/>/, `${shell} must render <Toast />`);
  }
});

const require = createRequire(import.meta.url);
const source = (file) => readFileSync(new URL(`../components/${file}`, import.meta.url), 'utf8');
// Runs a component file here and returns the named things in it. The app's own imports are left empty: these tests use none of them.
const load = (file, names, given = {}) => {
  const js = ts.transpileModule(`${source(file)}\nexport const picked = { ${names.join(', ')} };`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const get = (id) => given[id] ?? (id === '@/lib/theme' ? theme : /^(react|react-dom)(\/|$)/.test(id) ? require(id) : {});
  const exports = {}; new Function('require', 'exports', js)(get, exports);
  return exports.picked;
};

const twoProducts = { order_number: 'VC1', product_names: 'Cotton Cap, Hooded Shirt', sku: 'AA-9, ZZ-1', products: 2, quantity: 3, item_list: [{ name: 'Cotton Cap', sku: 'ZZ-1', quantity: 2 }, { name: 'Hooded Shirt', sku: 'AA-9', quantity: 1 }] };

test('Product Details shows name, total quantity and SKU, and the eye names every product with its quantity', () => {
  const { ProductCell } = load('Kit.jsx', ['ProductCell']);
  const html = renderToStaticMarkup(createElement(ProductCell, { r: twoProducts }));
  for (const text of ['>Cotton Cap, Hooded Shirt<', 'QTY: 3', 'SKU: AA-9, ZZ-1', 'Products in VC1: Cotton Cap, SKU ZZ-1, quantity 2; Hooded Shirt, SKU AA-9, quantity 1']) assert.ok(html.includes(text), `${text} missing in ${html}`);
  assert.ok(!html.includes('Product: '), 'the total quantity replaced the product count');
  const sku = (...skus) => renderToStaticMarkup(createElement(ProductCell, { r: { ...twoProducts, item_list: skus.map((k) => ({ name: 'Cap', sku: k, quantity: 1 })) } }));
  for (const none of ['CUSTOM', 'NA', 'MULTI', '', null]) { const h = sku(none); assert.ok(h.includes('SKU: -<') && h.includes('Cap, SKU -, quantity 1'), `no SKU (${none}) shows -: ${h}`); }
  assert.ok(sku('CUSTOM', 'TS-1').includes('SKU: TS-1<'), 'only the real SKU is listed');
  assert.match(renderToStaticMarkup(createElement(ProductCell, { r: {} })), /—/, 'an order without products shows a dash');
});

test('Track and Admin > All shipments use the same Product Details cell; in Admin it follows Customer & address', () => {
  for (const file of ['LiveTrack.jsx', 'LiveAdminQueues.jsx']) assert.match(source(file), /<ProductCell r=/, file);
  assert.match(source('LiveAdminQueues.jsx'), /'Customer & address', 'Product Details', 'Attempts'/);
  assert.match(source('LiveTrack.jsx'), /'Order ID', 'Date', 'Customer', 'Product Details', 'Payment', 'Pickup Address'/);
  assert.match(source('LiveTrack.jsx'), /<Pill state=\{r\.state\} \/>\{bookable\(r\) && .*>Book now<\/Btn>/, 'Book now is a button in Status, only for orders that can be booked');
  assert.match(source('LiveTrack.jsx'), /r\.assignment\.state === 'failed'\) && <Reason .*'Waiting' : 'Last booking failed'/, 'only an order whose last booking failed says so; a fresh order shows nothing');
});

test('Admin > All shipments export has the product columns, each value under its own heading', () => {
  const { SHIPMENT_EXPORT_HEAD: head, shipmentExportRow } = load('LiveAdminQueues.jsx', ['SHIPMENT_EXPORT_HEAD', 'shipmentExportRow']);
  const read = (r) => { const row = shipmentExportRow({ state: 'delivered', delivery_pincode: '800001', attempts: 1, ...r }); assert.equal(row.length, head.length); return (name) => row[head.indexOf(name)]; };
  const two = read(twoProducts);
  assert.deepEqual(['Delivery pincode', 'Product names', 'SKU', 'Quantity of each', 'Number of products', 'Total quantity', 'Attempts'].map(two), ['800001', 'Cotton Cap; Hooded Shirt', 'ZZ-1; AA-9', '2; 1', 2, 3, 1]);
  assert.equal(read({ products: 1, quantity: 4, item_list: [{ name: 'Mug', sku: 'M', quantity: 4 }] })('Quantity of each'), 4, 'one product: a number, so a spreadsheet can add it up');
});

test('Courier rules: the form saves what it shows, and a saved rule opens the same again', () => {
  const { toApi, fromApi } = load('CourierRules.jsx', ['toApi', 'fromApi']);
  const saved = { name: 'Bihar COD', weightOp: 'up_to', weightG: 1500, zone: 'Bihar', payment: 'cod', valueOp: 'below', valuePaise: 50000, couriers: ['Delhivery', 'Ekart'], strategy: 'performance', priority: 'high', active: true };
  for (const rule of [saved, { ...saved, weightOp: 'equal', zone: 'pan_india', payment: 'any', valueOp: 'above', valuePaise: 0, strategy: 'manual', priority: 'low', active: false }]) assert.deepEqual(toApi(fromApi({ id: 'r1', ...rule })), rule);
});

test('Courier rules: at most 6 couriers in a rule, and the hidden Status checkbox cannot scroll the page', () => {
  assert.equal(load('CourierRules.jsx', ['maxCouriers']).maxCouriers, 6);
  assert.match(source('CourierRules.jsx'), /\.status-toggle \{[^}]*position: relative/); // without it the navbar moved on short windows
});
