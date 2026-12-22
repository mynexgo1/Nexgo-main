import * as XLSX from 'xlsx';
import { TEMPLATE_COLUMNS } from './bulkTemplate.mjs';
import { ADDRESS_ERROR, WEIGHT_ERROR, addressLines, decimal, dimensionsMm, grams, itemTotalG, kgToGrams } from '../backend/src/shared/orderValues.ts';

const MAX_PRODUCTS_PER_ORDER = 5;

// Header text (any case/spacing/punctuation) → field. Kept loose so seller-made sheets import too.
const ALIASES = {
  ordernumber: 'orderNumber', orderid: 'orderNumber', orderno: 'orderNumber',
  customername: 'customerName', consigneename: 'customerName', fullname: 'customerName',
  companyname: 'companyName', company: 'companyName',
  phone: 'phone', mobile: 'phone', phonenumber: 'phone', alternatephone: 'alternatePhone', altphone: 'alternatePhone',
  email: 'email', address: 'address', addressline1: 'address', addressline2: 'address2', landmark: 'landmark',
  city: 'city', state: 'state', pincode: 'pincode', postcode: 'pincode', pin: 'pincode',
  sku: 'sku', productname: 'productName', product: 'productName', hsn: 'hsn', hsncode: 'hsn',
  quantity: 'quantity', qty: 'quantity', unitprice: 'price', price: 'price', unitpricers: 'price',
  weightg: 'weight', weightgrams: 'weight', unitweightg: 'weight', weight: 'weight',
  lengthcm: 'length', breadthcm: 'width', widthcm: 'width', heightcm: 'height',
  warehouseid: 'warehouseCode', pickupwarehouseid: 'warehouseCode', warehousecode: 'warehouseCode', whid: 'warehouseCode', whcode: 'warehouseCode',
  pickupwarehouse: 'warehouseName', pickupwarehousename: 'warehouseName', warehouse: 'warehouseName', warehousename: 'warehouseName',
  pickupwarehouseaddress: 'warehouseAddress', warehouseaddress: 'warehouseAddress', pickupaddress: 'warehouseAddress', pickupwarehousepincode: 'warehouseAddress',
  paymentmode: 'paymentMode', payment: 'paymentMode', codamount: 'codAmount', cod: 'codAmount',
  // SwiftCourier bulk sheet: one row per order, products in sku(1)/product(1)/quantity(1)/per_product_price(1)/total_price(1) ... columns.
  firstname: 'firstName', lastname: 'lastName', address1: 'address', address2: 'address2', parcelweightkg: 'weightKg', packageweightkg: 'weightKg', paymenttype: 'paymentMode', codcollectableamount: 'codAmount', weightkg: 'weightKg',
};
const WIDE_PRODUCT = /^(sku|product|quantity|perproductprice|totalprice)(\d{1,2})$/;
const WIDE_FIELD = { sku: 'sku', product: 'productName', quantity: 'quantity', perproductprice: 'price', totalprice: 'totalPrice' };
const cleanKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const text = (value) => String(value ?? '').trim();
const toPaise = (value) => Math.round((Number(value) || 0) * 100);

// Finds the header row (the first row with an "Order number" column) so title or
// instruction rows above the table don't break the import.
export function readRows(workbook) {
  for (const name of workbook.SheetNames) {
    const grid = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: '', blankrows: true });
    const headerIndex = grid.findIndex((row) => row.some((cell) => ALIASES[cleanKey(cell)] === 'orderNumber'));
    if (headerIndex < 0) continue;
    const keys = grid[headerIndex].map((cell) => cleanKey(cell));
    const fields = keys.map((k) => ALIASES[k]);
    // Wide (SwiftCourier) layout: product columns numbered 1..n on the same row as the order.
    const wide = keys.map((k, i) => { const m = WIDE_PRODUCT.exec(k); return m ? { i, n: Number(m[2]), field: WIDE_FIELD[m[1]] } : null; }).filter(Boolean);
    const out = [];
    grid.slice(headerIndex + 1).forEach((cells, offset) => {
      const row = { line: headerIndex + offset + 2 };
      fields.forEach((field, i) => { if (field && row[field] === undefined) row[field] = text(cells[i]); });
      if (!fields.some((field) => field && row[field])) return;
      if (!row.customerName && (row.firstName || row.lastName)) row.customerName = [row.firstName, row.lastName].filter(Boolean).join(' ');
      if (!wide.length) { out.push(row); return; }
      const numbers = [...new Set(wide.map((w) => w.n))].sort((x, y) => x - y);
      let first = true;
      for (const n of numbers) {
        const item = {};
        wide.filter((w) => w.n === n).forEach((w) => { item[w.field] = text(cells[w.i]); });
        if (!item.productName && !item.sku && !item.quantity && !item.price) continue;
        out.push({ ...row, ...item });
        first = false;
      }
      if (first) out.push(row);
    });
    return out;
  }
  return null;
}

// Rows sharing an order number become one order with several items; customer,
// payment and package come from the order's first row.
export function groupOrders(rows, products) {
  const orders = new Map();
  for (const row of rows) {
    const key = row.orderNumber || `__missing_${row.line}`;
    if (!orders.has(key)) orders.set(key, { ...row, lines: [row.line], items: [], errors: [] });
    const order = orders.get(key);
    if (order.lines[0] !== row.line) {
      order.lines.push(row.line);
      if (row.weightKg) {
        if (order.weightKg && decimal(order.weightKg) !== decimal(row.weightKg)) order.clash = 'Use one parcel weight (kg) for all rows of this order';
        else order.weightKg = row.weightKg;
      }
      // Rows under one order number are the products of ONE order. Another customer under the same number is a mistake in the sheet: taking the first customer would
      // silently drop the second one's parcel. (A blank cell on a product row is fine.)
      const differs = ['customerName', 'phone', 'address', 'pincode'].find((f) => row[f] && order[f] && row[f].toLowerCase() !== order[f].toLowerCase());
      if (differs && row.orderNumber) order.clash = `Order number ${row.orderNumber} is used for two different customers (rows ${order.lines[0]} and ${row.line} differ in ${{ customerName: 'customer name', phone: 'phone', address: 'address', pincode: 'pincode' }[differs]}). Give each order its own number`;
    }
    const product = row.sku ? products.find((p) => p.sku?.toLowerCase() === row.sku.toLowerCase()) : null;
    order.items.push({
      productId: product?.id, sku: row.sku || product?.sku || 'CUSTOM', name: row.productName || product?.name || '',
      hsn: row.hsn || product?.hsn_code || '', quantity: Number(row.quantity || 0),
      pricePaise: row.price !== '' && row.price !== undefined ? toPaise(row.price) : Number(product?.unit_price_paise || 0),
      weight: row.weight || product?.weight_g || 0, line: row.line, totalPrice: row.totalPrice,
    });
  }
  return [...orders.values()].map((order) => validate(order));
}

export function validate(order) {
  const errors = [];
  const rawPayment = (order.paymentMode || '').toLowerCase().trim();
  const paymentMode = rawPayment === 'cod' ? 'cod' : 'prepaid';
  const phone = (order.phone || '').replace(/\D/g, '').slice(-10);
  const alternatePhone = (order.alternatePhone || '').replace(/\D/g, '').slice(-10);
  if (!order.orderNumber) errors.push('Order number is required');
  else if (order.orderNumber.length > 100) errors.push('Use up to 100 characters for the order number');
  if (order.clash) errors.push(order.clash);
  if (rawPayment && !['cod', 'prepaid', 'pp', 'pre-paid', 'pre paid'].includes(rawPayment)) errors.push('Payment type must be COD or Prepaid');
  if (!order.customerName || order.customerName.length < 2) errors.push('Customer name is required');
  if (!/^[6-9]\d{9}$/.test(phone)) errors.push('Enter a valid 10-digit phone');
  if (alternatePhone && !/^[6-9]\d{9}$/.test(alternatePhone)) errors.push('Alternate phone must be a 10-digit number');
  const lines = addressLines(order.address || '', order.address2);
  if (!order.address || order.address.trim().length < 3) errors.push('Address is required');
  else if (!lines) errors.push(ADDRESS_ERROR);
  if (!/^\d{6}$/.test(order.pincode || '')) errors.push('Enter a 6-digit pincode');
  if (order.items.length > MAX_PRODUCTS_PER_ORDER) errors.push(`An order can have at most ${MAX_PRODUCTS_PER_ORDER} products, but this order number has ${order.items.length} product rows. Split it into separate orders`);
  order.items.forEach((item) => {
    const at = order.items.length > 1 ? ` (row ${item.line})` : '';
    if (!item.name || item.name.length < 2) errors.push(`Product name or a saved SKU is required${at}`);
    if (!(item.quantity > 0 && item.quantity <= 10000 && Number.isInteger(item.quantity))) errors.push(`Quantity must be a whole number from 1 to 10000${at}`);
    if (item.hsn && !/^\d{4,8}$/.test(item.hsn)) errors.push(`HSN must be 4–8 digits${at}`);
    if (item.totalPrice !== undefined && item.totalPrice !== '' && Math.abs(item.quantity * (item.pricePaise / 100) - Number(item.totalPrice)) > 0.01) errors.push(`Total price does not match quantity × unit price${at}`);
  });
  // Weight (kg) is a parcel total, even on a multi-product order. Weight (g)
  // is per unit. Never derive a fake unit weight by dividing the parcel.
  const units = order.items.map((i) => ({ quantity: i.quantity, weightG: decimal(i.weight) }));
  if (units.some((i) => !Number.isFinite(grams(i.weightG)))) errors.push('Unit weight must be a number from 0 to 500000 g');
  const weightG = order.weightKg ? kgToGrams(order.weightKg) : itemTotalG(units);
  if (!(weightG > 0)) errors.push(weightG === 0 ? 'Weight (g) is required' : WEIGHT_ERROR);
  const dims = dimensionsMm([order.length, order.width, order.height]);
  if (!dims.every(Number.isFinite)) errors.push('Length, breadth and height must each be 1 to 500 cm');
  const subtotal = order.items.reduce((sum, item) => sum + item.quantity * item.pricePaise, 0);
  // Blank COD amount on a COD order means "collect the order value".
  const codAmountPaise = paymentMode === 'cod' ? (order.codAmount ? toPaise(order.codAmount) : subtotal) : 0;
  if (paymentMode === 'cod' && !(codAmountPaise > 0)) errors.push('COD orders need a value to collect');
  if (paymentMode === 'cod' && codAmountPaise > subtotal) errors.push('COD amount cannot exceed the order value');
  return { ...order, ...(lines ? { address: lines.addressLine1, address2: lines.addressLine2 || '' } : {}), phone, alternatePhone, paymentMode, codAmountPaise, subtotal, weightG, dims: dims.every(Number.isFinite) ? dims : null, errors, quote: null };
}

export const isFailed = (o) => !o.created && !!(o.errors.length || o.failure); // not saved: goes into the re-upload file
export const needsCourier = (o) => !!(o.created && o.unassigned); // saved in NEXGO, no courier yet: assign from Track, never re-upload
export const failureReason = (o) => o.failure || o.errors.join(' | ');
// How each template column is filled from a parsed order (and one of its product lines).
const CELL = {
  orderNumber: (o) => o.orderNumber || '', paymentMode: (o) => (o.paymentMode === 'cod' ? 'COD' : 'Prepaid'), codAmount: (o) => o.codAmount || '', customerName: (o) => o.customerName || '', phone: (o) => o.phone || '',
  alternatePhone: (o) => o.alternatePhone || '', email: (o) => o.email || '', companyName: (o) => o.companyName || '', address: (o) => o.address || '', address2: (o) => o.address2 || '', landmark: (o) => o.landmark || '',
  pincode: (o) => o.pincode || '', city: (o) => o.city || '', state: (o) => o.state || '', warehouseCode: (o) => o.whCode || o.warehouseCode || '',
  sku: (o, i) => (i.sku && i.sku !== 'CUSTOM' ? i.sku : ''), productName: (o, i) => i.name || '', hsn: (o, i) => i.hsn || '', quantity: (o, i) => i.quantity || '', price: (o, i) => (i.pricePaise ? i.pricePaise / 100 : ''),
  weight: (o, i) => i.weight || '', weightKg: (o) => o.weightKg || '', length: (o) => o.length || '', width: (o) => o.width || '', height: (o) => o.height || '',
};
export function failedRows(orders) {
  const rows = [];
  for (const o of orders.filter(isFailed)) {
    o.items.forEach((item, i) => rows.push([...TEMPLATE_COLUMNS.map((c) => CELL[c.key](o, item)), i === 0 ? failureReason(o) : '', i === 0 ? o.lines.join(', ') : '']));
  }
  return rows;
}

export const payloadOf = (o) => ({
    warehouseId: o.warehouseId, orderNumber: o.orderNumber, orderFlow: 'forward', channel: 'bulk_upload', notes: 'Created from bulk order upload',
    paymentMode: o.paymentMode, codAmountPaise: o.codAmountPaise,
    customer: { fullName: o.customerName, companyName: o.companyName || undefined, email: o.email || undefined, phone: o.phone, alternatePhone: o.alternatePhone || undefined, addressLine1: o.address, addressLine2: o.address2 || undefined, landmark: o.landmark || undefined, city: o.city, state: o.state, pincode: o.pincode },
    items: o.items.map((i) => ({ productId: i.productId, sku: i.sku, name: i.name, hsnCode: i.hsn || undefined, quantity: i.quantity, unitPricePaise: i.pricePaise, weightG: grams(decimal(i.weight)) })),
    package: { weightG: o.weightG, ...(o.dims ? { lengthMm: o.dims[0], widthMm: o.dims[1], heightMm: o.dims[2] } : {}) },
  });

export function editedRow(row, form, orders = []) {
  // The modal edits the entire parcel in grams. Keep known per-unit weights,
  // and let a correction replace a missing or malformed weight on a single item.
  const parcel = decimal(form.weight);
  const items = row.items.map((item) => {
    const unit = grams(decimal(item.weight));
    if (row.items.length === 1 && item.quantity === 1 && !unit) return { ...item, weight: parcel };
    return item;
  });
  const orderNumber = (form.orderNumber ?? row.orderNumber ?? '').trim();
  const fixed = validate({ ...row, ...form, orderNumber, items, weightKg: String(parcel / 1000) });
  if (orderNumber && orders.some((other) => other !== row && other.orderNumber === orderNumber)) {
    fixed.errors.push('This order number is already in the upload. Use a different number.');
  }
  if (!fixed.warehouseId) fixed.errors.push('Select a pickup warehouse.');
  return fixed;
}
