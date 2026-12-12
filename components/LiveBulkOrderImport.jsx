'use client';

import { assignInBatches } from '@/lib/assignBatches';
import { applyAssignmentResults, bookingSentence, summarizeBulk } from '@/lib/bulkOutcome';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { apiFetch, ApiError, isFundsMessage } from '@/lib/api';
import { useClientPages } from '@/lib/useClientPages';
import { Pagination, Spinner } from './Kit';
import { useAppState } from '@/lib/AppStateContext';
import { TEMPLATE_COLUMNS, TEMPLATE_HEADERS, TEMPLATE_SAMPLE_ROWS } from '@/lib/bulkTemplate.mjs';
import { saveRows } from '@/lib/exportFile';
import * as T from '@/lib/theme';

const CARD = { background: 'var(--nx-surface)', border: '1px solid var(--nx-border)', borderRadius: 10, boxShadow: '0 1px 2px rgba(20,44,66,.04), 0 8px 24px rgba(20,44,66,.045)' };
const MAX_ORDERS = 5000;
const MAX_PRODUCTS_PER_ORDER = 5; // hard cap, same as the API and the database
const MAX_ROWS = 20000;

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
  weightg: 'weight', unitweightg: 'weight', weight: 'weight',
  lengthcm: 'length', breadthcm: 'width', widthcm: 'width', heightcm: 'height',
  warehouseid: 'warehouseCode', pickupwarehouseid: 'warehouseCode', warehousecode: 'warehouseCode', whid: 'warehouseCode', whcode: 'warehouseCode',
  pickupwarehouse: 'warehouseName', pickupwarehousename: 'warehouseName', warehouse: 'warehouseName', warehousename: 'warehouseName',
  pickupwarehouseaddress: 'warehouseAddress', warehouseaddress: 'warehouseAddress', pickupaddress: 'warehouseAddress', pickupwarehousepincode: 'warehouseAddress',
  paymentmode: 'paymentMode', payment: 'paymentMode', codamount: 'codAmount', cod: 'codAmount',
  // SwiftCourier bulk sheet: one row per order, products in sku(1)/product(1)/quantity(1)/per_product_price(1)/total_price(1) ... columns.
  firstname: 'firstName', lastname: 'lastName', address1: 'address', paymenttype: 'paymentMode', codcollectableamount: 'codAmount', weightkg: 'weightKg',
};
const WIDE_PRODUCT = /^(sku|product|quantity|perproductprice|totalprice)(\d{1,2})$/;
const WIDE_FIELD = { sku: 'sku', product: 'productName', quantity: 'quantity', perproductprice: 'price', totalprice: 'totalPrice' };
const cleanKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const text = (value) => String(value ?? '').trim();
const toPaise = (value) => Math.round((Number(value) || 0) * 100);
const inr = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function Action({ children, onClick, primary = false, disabled = false }) {
  return <button type="button" disabled={disabled} onClick={onClick} style={{ minHeight: 36, padding: '0 13px', borderRadius: 9, border: `1px solid ${primary ? T.NAVY : T.INPUT_BORDER}`, background: primary ? T.NAVY : T.SURFACE, color: primary ? '#fff' : T.TEXT, fontSize: 12.5, fontWeight: 750, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.55 : 1 }}>{children}</button>;
}

function SummaryCard({ label, value, tone = T.ACCENT, icon }) {
  return (
    <section style={{ ...CARD, minHeight: 82, padding: '14px 15px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderLeft: `3px solid ${tone}` }}>
      <div>
        <span style={{ display: 'block', color: T.TEXT_MUTED, fontSize: 11, fontWeight: 800, letterSpacing: '.04em' }}>{label}</span>
        <b style={{ display: 'block', marginTop: 8, color: T.TEXT, fontSize: 24, lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{value}</b>
      </div>
      <div style={{ width: 42, height: 42, borderRadius: 10, display: 'grid', placeItems: 'center', background: `${tone}16`, color: tone, fontSize: 20, fontWeight: 850 }}>{icon}</div>
    </section>
  );
}

// Finds the header row (the first row with an "Order number" column) so title or
// instruction rows above the table don't break the import.
function readRows(workbook) {
  for (const name of workbook.SheetNames) {
    const grid = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: '', blankrows: false });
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
        const line = { ...row, ...item };
        // The sheet gives one weight for the whole parcel: carry it on the first product line (per-unit grams).
        if (row.weightKg && !row.weight) line.weight = first ? String((Number(row.weightKg) * 1000) / (Number(item.quantity) || 1)) : '0';
        out.push(line); first = false;
      }
      if (first) out.push(row.weightKg && !row.weight ? { ...row, weight: String(Number(row.weightKg) * 1000) } : row);
    });
    return out;
  }
  return null;
}

// Rows sharing an order number become one order with several items; customer,
// payment and package come from the order's first row.
function groupOrders(rows, products) {
  const orders = new Map();
  for (const row of rows) {
    const key = row.orderNumber || `__missing_${row.line}`;
    if (!orders.has(key)) orders.set(key, { ...row, lines: [row.line], items: [], errors: [] });
    const order = orders.get(key);
    if (order.lines[0] !== row.line) {
      order.lines.push(row.line);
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
      weight: Number(row.weight || product?.weight_g || 0), line: row.line, totalPrice: row.totalPrice,
    });
  }
  return [...orders.values()].map((order) => validate(order));
}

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
  // Blank COD amount on a COD order means "collect the order value".
  const codAmountPaise = paymentMode === 'cod' ? (order.codAmount ? toPaise(order.codAmount) : subtotal) : 0;
  if (paymentMode === 'cod' && !(codAmountPaise > 0)) errors.push('COD orders need a value to collect');
  if (paymentMode === 'cod' && codAmountPaise > subtotal) errors.push('COD amount cannot exceed the order value');
  return { ...order, phone, alternatePhone, paymentMode, codAmountPaise, subtotal, weightG, dims: dimCount === 3 ? dims : null, errors, quote: null };
}

// A re-upload-ready file: the failed orders laid out in the same columns as the NEXGO template, plus an Error column.
// Fix the cells, delete the Error column (or leave it, it is ignored) and upload the file again.
// Only real problems are failures: bad data, an order that could not be created, or an assignment that failed after creation (with the courier's own reason).
// A missing rate preview is not one: couriers are assigned only after the order is created.
const isFailed = (o) => !o.created && !!(o.errors.length || o.failure); // not saved: goes into the re-upload file
const needsCourier = (o) => !!(o.created && o.unassigned); // saved in NEXGO, no courier yet: assign from Track, never re-upload
const failureReason = (o) => o.failure || o.errors.join(' | ');
// How each template column is filled from a parsed order (and one of its product lines).
const CELL = {
  orderNumber: (o) => o.orderNumber || '', paymentMode: (o) => (o.paymentMode === 'cod' ? 'COD' : 'Prepaid'), codAmount: (o) => o.codAmount || '', customerName: (o) => o.customerName || '', phone: (o) => o.phone || '',
  alternatePhone: (o) => o.alternatePhone || '', email: (o) => o.email || '', companyName: (o) => o.companyName || '', address: (o) => o.address || '', address2: (o) => o.address2 || '', landmark: (o) => o.landmark || '',
  pincode: (o) => o.pincode || '', city: (o) => o.city || '', state: (o) => o.state || '', warehouseCode: (o) => o.whCode || o.warehouseCode || '',
  sku: (o, i) => (i.sku && i.sku !== 'CUSTOM' ? i.sku : ''), productName: (o, i) => i.name || '', hsn: (o, i) => i.hsn || '', quantity: (o, i) => i.quantity || '', price: (o, i) => (i.pricePaise ? i.pricePaise / 100 : ''),
  weight: (o, i) => i.weight || '', length: (o) => o.length || '', width: (o) => o.width || '', height: (o) => o.height || '',
};
function failedRows(orders) {
  const rows = [];
  for (const o of orders.filter(isFailed)) {
    o.items.forEach((item, i) => rows.push([...TEMPLATE_COLUMNS.map((c) => CELL[c.key](o, item)), i === 0 ? failureReason(o) : '', i === 0 ? o.lines.join(', ') : '']));
  }
  return rows;
}
// Excel or CSV, same columns as the NEXGO template plus an Error column, so the file can be corrected and uploaded again.
function downloadFailedOrders(orders, fileName, format = 'xlsx') {
  const base = `${fileName.replace(/\.[^.]+$/, '') || 'bulk-orders'}-failed-orders`;
  saveRows([[...TEMPLATE_HEADERS, 'Error (fix and re-upload)', 'Row in uploaded file'], ...failedRows(orders)], base, format, 'Orders');
  return new Set(orders.filter(isFailed).map((o) => o.orderNumber)).size;
}

function downloadErrorReport(orders, fileName, format = 'xlsx') {
  const rows = orders.filter((o) => isFailed(o) || needsCourier(o)).map((o) => [o.orderNumber || '', o.lines.join(', '), needsCourier(o) ? 'Saved, no courier' : 'Not saved', failureReason(o)]);
  saveRows([['Order number', 'Sheet rows', 'Status', 'Problem'], ...rows], `${fileName.replace(/\.[^.]+$/, '') || 'bulk-orders'}-errors`, format, 'Errors');
}

// The pickup warehouse for an order: the one whose ID (WH000004) is in the sheet, else the one chosen on the page.
// Older sheets with a warehouse name / address column still work.
// The API allows 300 requests a minute; a big file can touch that, so a "too many requests" answer is waited out and retried instead of failing the order.
async function apiFetchPatient(path, options, tries = 8) {
  for (let attempt = 1; ; attempt++) {
    try { return await apiFetch(path, options); }
    catch (error) { if (!(error instanceof ApiError) || error.status !== 429 || attempt >= tries) throw error; await new Promise((r) => setTimeout(r, Math.min(4000 * attempt, 15000))); } // waits 4, 8, 12, 15 ... s: longer than the 60 s rate-limit window in total
  }
}

function pickWarehouse(order, list, fallback) {
  const code = (order.warehouseCode || '').trim().toUpperCase();
  if (code) {
    const byCode = list.find((w) => (w.warehouse_code || '').toUpperCase() === code);
    return byCode ? { warehouse: byCode } : { error: `Warehouse ID "${order.warehouseCode}" was not found. Use an ID from Settings > Warehouse (for example ${list[0]?.warehouse_code || 'WH000001'}), or leave it blank` };
  }
  const name = (order.warehouseName || '').trim().toLowerCase(); const addr = (order.warehouseAddress || '').trim().toLowerCase();
  if (!name && !addr) return { warehouse: fallback };
  const hay = (w) => [w.name, w.address_line_1, w.address_line_2, w.city, w.state, w.pincode].filter(Boolean).join(' ').toLowerCase();
  const byName = name && list.find((w) => w.name.trim().toLowerCase() === name);
  const byAddress = !byName && list.find((w) => { const text = hay(w); const pin = (addr.match(/\d{6}/) || [])[0]; return (addr && (text.includes(addr) || (w.address_line_1 && addr.includes(w.address_line_1.toLowerCase())))) || (!name && pin && w.pincode === pin); });
  const found = byName || byAddress;
  return found ? { warehouse: found } : { error: `Pickup warehouse "${order.warehouseName || order.warehouseAddress}" was not found. Use a warehouse ID from Settings > Warehouse, or leave it blank` };
}

export default function LiveBulkOrderImport({ mobile, embedded = false }) {
  const { nav, showToast } = useAppState();
  const inputRef = useRef(null);
  const [orders, setOrders] = useState([]);

  // Inline editing state for failed orders
  const [editingOrder, setEditingOrder] = useState(null);
  const [editError, setEditError] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editForm, setEditForm] = useState({
    customerName: '',
    phone: '',
    alternatePhone: '',
    address: '',
    address2: '',
    landmark: '',
    city: '',
    state: '',
    pincode: '',
    weight: '',
    length: '',
    width: '',
    height: '',
    paymentMode: 'prepaid',
    codAmount: ''
  });

  // Load order data into edit form
  const loadOrderForEdit = useCallback((order) => {
    setEditError('');
    setEditingOrder(order);
    setEditForm({
      customerName: order.customerName || '',
      phone: order.phone || '',
      alternatePhone: order.alternatePhone || '',
      address: order.address || '',
      address2: order.address2 || '',
      landmark: order.landmark || '',
      city: order.city || '',
      state: order.state || '',
      pincode: order.pincode || '',
      weight: order.items[0]?.weight || '',
      length: order.length || '',
      width: order.width || '',
      height: order.height || '',
      paymentMode: order.paymentMode,
      codAmount: order.codAmount || ''
    });
  }, []);

  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState('');
  // What happens to the orders after they are created: assign by the seller's priority list, leave them in Track > Ready to ship, or one chosen courier.
  const [assignMode, setAssignMode] = useState('none');
  const [courierPick, setCourierPick] = useState('');
  const [courierOptions, setCourierOptions] = useState(null);
  const [creating, setCreating] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState(null);
  const [warehouses, setWarehouses] = useState(null);
  useEffect(() => { let live = true; apiFetch('/v1/shipping/courier-options').then((x) => live && setCourierOptions(x.items || [])).catch(() => live && setCourierOptions([])); return () => { live = false; }; }, []);
  const [warehouseId, setWarehouseId] = useState('');
  useEffect(() => {
    apiFetch('/v1/warehouses').then((x) => {
      const list = (x.items || []).filter((w) => w.is_active !== false);
      setWarehouses(list);
      setWarehouseId((list.find((w) => w.is_default) || list[0])?.id || '');
    }).catch(() => setWarehouses([]));
  }, []);
  const warehouse = (warehouses || []).find((w) => w.id === warehouseId);

  const importFile = async (file) => {
    if (!file) return;
    if (!/\.(xlsx|xls|csv)$/i.test(file.name)) return showToast('Upload an .xlsx, .xls or .csv file.', 'error');
    if (file.size > 5 * 1024 * 1024) return showToast('Use a file smaller than 5 MB.', 'error');
    if (!warehouse) return showToast('Add a pickup warehouse first (Settings → Warehouse). Orders are picked up from your default warehouse.', 'error');
    setLoading(true); setOrders([]); setResult(null); setFileName(file.name);
    try {
      const productData = await apiFetch('/v1/products');
      const rows = readRows(XLSX.read(await file.arrayBuffer(), { type: 'array' }));
      if (!rows) throw new Error('No "Order number" column found. Start from the NEXGO template.');
      if (!rows.length) throw new Error('The sheet has headers but no order rows.');
      if (rows.length > MAX_ROWS) throw new Error(`Import up to ${MAX_ROWS} rows at a time.`);
      const grouped = groupOrders(rows, productData.items || []).map((o) => {
        const w = pickWarehouse(o, warehouses || [], warehouse);
        return w.error ? { ...o, warehouseId: warehouse.id, errors: [...o.errors, w.error] } : { ...o, warehouseId: w.warehouse.id, whPincode: w.warehouse.pincode, whName: w.warehouse.name, whCode: w.warehouse.warehouse_code };
      });
      if (grouped.length > MAX_ORDERS) throw new Error(`Import up to ${MAX_ORDERS} orders at a time.`);

      // Resolve city/state from pincode where the sheet left them blank: distinct pincodes only, 20 per request (a few thousand orders share a few hundred pincodes).
      const needed = [...new Set(grouped.filter((o) => !o.errors.length && !(o.city && o.state) && /^\d{6}$/.test(o.pincode || '')).map((o) => o.pincode))];
      const resolved = new Map(); const unchecked = new Set();
      const chunks = []; for (let i = 0; i < needed.length; i += 20) chunks.push(needed.slice(i, i + 20));
      let finished = 0;
      const worker = async () => {
        while (chunks.length) {
          const chunk = chunks.shift();
          try { const r = await apiFetch('/v1/locations/resolve', { method: 'POST', body: { pincodes: chunk } }); for (const [pin, place] of Object.entries(r.items || {})) if (place) resolved.set(pin, place); }
          catch { chunk.forEach((pin) => unchecked.add(pin)); }
          finished += chunk.length; setProgress(`Looking up pincodes… ${Math.min(finished, needed.length)} of ${needed.length}`);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      setProgress('');
      const located = grouped.map((o) => {
        if (o.errors.length || (o.city && o.state)) return o;
        const l = resolved.get(o.pincode);
        if (l) return { ...o, city: o.city || l.city, state: o.state || l.state, located: true };
        return { ...o, errors: [...o.errors, unchecked.has(o.pincode)
          ? `Pincode ${o.pincode} could not be checked just now. Upload the file again, or enter the city and state in the sheet`
          : `Pincode ${o.pincode} could not be found in the India Post directory. Check the pincode, or enter the city and state in the sheet`] };
      });
      const quoted = located;
      setOrders(quoted);
      const invalid = quoted.filter((o) => o.errors.length).length;
      if (invalid) showToast(`${invalid} order${invalid === 1 ? '' : 's'} have a problem and will be listed as failed.`, 'error');
      setLoading(false);
      // One step, like SwiftCourier: the valid orders are created right away, the failed ones are listed with their reasons.
      await createOrders(quoted.filter((o) => !o.errors.length), quoted);
    } catch (error) {
      showToast(error instanceof ApiError ? error.message : error.message || 'Unable to read this file.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const validOrders = orders.filter((o) => !o.errors.length && !o.created && (!o.failure || o.retry)); // a row the server refused needs a corrected sheet: pressing Create again cannot help
  // `list` = the orders to create, `all` = every order on the page (defaults to what is on screen: used by the Retry button).
  const createOrders = async (list = validOrders, all = orders) => {
    if (!list.length) return;
    if (assignMode === 'one' && !courierPick) { showToast('Choose the courier to use, or pick another option.', 'error'); return; }
    setCreating(true);
    const outcome = new Map();
    try {
    const validOrders = list;
    // Orders are created 50 per request (POST /v1/orders/bulk): one request per order would take 15+ minutes for a big sheet under the API's rate limit.
    const payloadOf = (o) => ({
          warehouseId: o.warehouseId, orderNumber: o.orderNumber, orderFlow: 'forward', channel: 'bulk_upload', notes: 'Created from bulk order upload',
          paymentMode: o.paymentMode, codAmountPaise: o.codAmountPaise,
          customer: { fullName: o.customerName, companyName: o.companyName || undefined, email: o.email || undefined, phone: o.phone, alternatePhone: o.alternatePhone || undefined, addressLine1: o.address, addressLine2: o.address2 || undefined, landmark: o.landmark || undefined, city: o.city, state: o.state, pincode: o.pincode },
          items: o.items.map((i) => ({ productId: i.productId, sku: i.sku, name: i.name, hsnCode: i.hsn || undefined, quantity: i.quantity, unitPricePaise: i.pricePaise, weightG: Math.round(i.weight) })),
          package: { weightG: o.weightG, ...(o.dims ? { lengthMm: o.dims[0], widthMm: o.dims[1], heightMm: o.dims[2] } : {}) },
        });
    // 50 orders per request (the server saves a whole request in one set-based transaction), 4 requests at a time: 5,000 orders = 100 requests, a few seconds.
    // Re-uploading the same file is safe: an order number that already exists comes back as { existing: true } and is counted as already in NEXGO.
    const chunks = []; for (let i = 0; i < validOrders.length; i += 50) chunks.push(validOrders.slice(i, i + 50));
    let existing = 0; let finished = 0;
    const createWorker = async () => {
      while (chunks.length) {
        const chunk = chunks.shift();
        try {
          const res = await apiFetchPatient('/v1/orders/bulk', { method: 'POST', body: { orders: chunk.map(payloadOf) } });
          chunk.forEach((o, k) => { const r = res.results?.find((x) => x.index === k); if (r?.existing) existing += 1; outcome.set(o.orderNumber, r?.ok ? { created: true, orderId: r.id, existing: !!r.existing } : { failure: r?.error || 'Not created' }); });
        } catch (error) {
          chunk.forEach((o) => outcome.set(o.orderNumber, { failure: error instanceof ApiError ? error.message : 'Not created', retry: !(error instanceof ApiError) || error.status === 0 || error.status === 429 || error.status >= 500 })); // the request failed, not the row
        }
        finished += chunk.length; setProgress(`Creating orders… ${finished} of ${validOrders.length}`);
      }
    };
    setProgress(`Creating orders… 0 of ${validOrders.length}`);
    await Promise.all([createWorker(), createWorker(), createWorker(), createWorker()]);
    // Allocate couriers by the seller's priority list (Settings > Courier rules). Orders no courier could take stay listed as failed.
    const made = assignMode === 'none' ? [] : [...outcome.values()].filter((x) => x.orderId);
    const [pickProvider, pickService] = courierPick.split(':');
    const chosenCourier = assignMode === 'one' && pickProvider ? { providerCode: pickProvider, serviceCode: pickService } : {};
    // Couriers are assigned in small parallel batches (lib/assignBatches.js): each order is a live booking call of several seconds,
    // and one request that runs over 60 seconds is cut off by the proxy.
    if (made.length) {
      let results = [];
      try {
        results = await assignInBatches(made.map((x) => x.orderId), { courier: assignMode === 'one' && pickProvider ? chosenCourier : undefined, onProgress: (n, total) => setProgress(`Assigning couriers… ${n} of ${total}`) });
      } catch (error) {
        // The orders ARE saved; only the courier step (or reading its progress) failed. Never report the upload as failed: the batch keeps running on the server.
        results = []; showToast(`Your orders are saved. The courier step could not be followed from here (${error instanceof ApiError ? error.message : 'connection problem'}); it continues on our servers. Check Track in a minute.`, 'error', 10000);
      }
      // Sent for booking but no answer (courier booking paused, worker busy, progress unreadable): SAVED and waiting, never reported as booked (lib/bulkOutcome.js, UX-008).
      const merged = applyAssignmentResults(outcome, made.map((x) => x.orderId), results);
      outcome.clear(); for (const [k, v] of merged) outcome.set(k, v);
    }
    } finally { setProgress(''); setCreating(false); } // whatever happened above, the page never stays stuck on "Creating…"
    const next = all.map((o) => (outcome.has(o.orderNumber) ? { ...o, ...outcome.get(o.orderNumber) } : o));
    setOrders(next);
    const summary = summarizeBulk(next);
    const { created, queued, booked } = summary;
    const failed = next.filter(isFailed).length;
    setResult({ total: next.length, created, failed, existing, queued, booked });
    if (existing) showToast(`${Math.max(created - existing, 0)} unique order${created - existing === 1 ? '' : 's'} added. ${existing} duplicate${existing === 1 ? '' : 's'} discarded (already in NEXGO).`);
    if (summary.refused || (created && !existing)) {
      if (assignMode === 'none') showToast(`${created} order${created === 1 ? '' : 's'} created. Choose couriers in Track > Ready to ship.`);
      else showToast(bookingSentence(summary), queued || summary.refused ? 'error' : 'success', queued || summary.refused ? 9000 : undefined);
    }
    const fundsStop = next.find((o) => isFundsMessage(o.failure));
    if (fundsStop) showToast(fundsStop.failure, 'error', 8000); // debit limit reached or wallet empty: said plainly and left on screen longer
    else if (failed) showToast(`${failed} order${failed === 1 ? '' : 's'} not saved. Download “Orders to fix”, correct the cells and upload that file.`, 'error');
    return next; // callers (the one-click edit-save) read the outcome straight from here, no waiting for a re-render
  };

  // One-click save of a corrected failed order: apply the edits, re-validate the
  // whole order (phone, pincode, parcel weight from the items, COD value), then
  // create it right away - the seller should not have to find a separate
  // "Create orders" button afterwards. If anything still fails the modal stays
  // open with the reason on screen. This creates the single order directly (the
  // same payload the bulk path sends) instead of going through createOrders,
  // whose early returns (e.g. "one courier" mode with no courier picked) would
  // silently do nothing and leave the seller staring at a generic message.
  const saveEditOrder = useCallback(async () => {
    if (!editingOrder || !editingOrder.orderNumber || savingEdit) return;
    setEditError('');
    const current = orders.find((o) => o.orderNumber === editingOrder.orderNumber);
    if (!current) return; // Safety check: order not found in current state
    const base = { ...current, ...editForm };
    // The parcel weight that is sent is the first item's weight: put the edited value there too.
    const items = (base.items || []).map((item, i) => (i === 0 ? { ...item, weight: Number(editForm.weight) || 0 } : item));
    const fixed = validate({ ...base, items, warehouseId: current.warehouseId, whCode: current.whCode, warehouseCode: current.warehouseCode });
    if (fixed.errors.length) { setEditError(fixed.errors.join(' · ')); return; }
    setSavingEdit(true);
    try {
      const res = await apiFetchPatient('/v1/orders/bulk', {
        method: 'POST',
        body: {
          orders: [{
            warehouseId: fixed.warehouseId, orderNumber: fixed.orderNumber, orderFlow: 'forward', channel: 'bulk_upload', notes: 'Created from bulk order upload (edited)',
            paymentMode: fixed.paymentMode, codAmountPaise: fixed.codAmountPaise,
            customer: { fullName: fixed.customerName, companyName: fixed.companyName || undefined, email: fixed.email || undefined, phone: fixed.phone, alternatePhone: fixed.alternatePhone || undefined, addressLine1: fixed.address, addressLine2: fixed.address2 || undefined, landmark: fixed.landmark || undefined, city: fixed.city, state: fixed.state, pincode: fixed.pincode },
            items: fixed.items.map((i) => ({ productId: i.productId, sku: i.sku, name: i.name, hsnCode: i.hsn || undefined, quantity: i.quantity, unitPricePaise: i.pricePaise, weightG: Math.round(i.weight) })),
            package: { weightG: fixed.weightG, ...(fixed.dims ? { lengthMm: fixed.dims[0], widthMm: fixed.dims[1], heightMm: fixed.dims[2] } : {}) },
          }],
        },
      });
      const r = (res.results || []).find((x) => x.index === 0);
      if (!r || !r.ok) {
        const reason = r?.error || 'This order could not be created.';
        setOrders((prev) => prev.map((o) => (o.orderNumber === editingOrder.orderNumber ? { ...fixed, created: false, failure: reason, retry: false } : o)));
        setEditError(reason);
        return;
      }
      // Created (or already existed under this number): update the order with proper outcome state.
      // We must clear all error/failure state and set created=true so the order moves out of "Not saved".
      setOrders((prev) => {
        const idx = prev.findIndex((o) => o.orderNumber === editingOrder.orderNumber);
        if (idx === -1) return prev; // Order no longer exists in state
        const updated = {
          ...prev[idx],
          orderNumber: fixed.orderNumber,
          customerName: fixed.customerName,
          phone: fixed.phone,
          alternatePhone: fixed.alternatePhone || '',
          address: fixed.address,
          address2: fixed.address2 || '',
          landmark: fixed.landmark || '',
          city: fixed.city,
          state: fixed.state,
          pincode: fixed.pincode,
          paymentMode: fixed.paymentMode,
          codAmountPaise: fixed.codAmountPaise,
          weightG: fixed.weightG,
          dims: fixed.dims,
          items: fixed.items,
          created: true,
          orderId: r.id,
          existing: !!r.existing,
          failure: undefined,
          retry: false,
          errors: [],
          unassigned: undefined,
          queued: undefined,
          awb: undefined
        };
        const next = [...prev];
        next[idx] = updated;
        return next;
      });
      setEditingOrder(null); setEditError('');
      showToast(r.existing ? 'This order number already exists in NEXGO (already created).' : 'Order created. Find it in Track > Ready to ship.');
    } catch (e) {
      const reason = e instanceof ApiError ? e.message : 'This order could not be created. Please try again.';
      setOrders((prev) => {
        const idx = prev.findIndex((o) => o.orderNumber === editingOrder.orderNumber);
        if (idx === -1) return prev;
        const current = prev[idx];
        const next = [...prev];
        next[idx] = {
          ...current,
          orderNumber: fixed.orderNumber,
          customerName: editForm.customerName,
          phone: editForm.phone,
          alternatePhone: editForm.alternatePhone || '',
          address: editForm.address,
          address2: editForm.address2 || '',
          landmark: editForm.landmark || '',
          city: editForm.city,
          state: editForm.state,
          pincode: editForm.pincode,
          weightG: fixed.weightG,
          dims: fixed.dims,
          items: fixed.items,
          created: false,
          failure: reason,
          retry: true,
          errors: []
        };
        return next;
      });
      setEditError(reason);
    } finally {
      setSavingEdit(false);
    }
  }, [editingOrder, editForm, savingEdit, orders]); // eslint-disable-line react-hooks/exhaustive-deps -- apiFetchPatient/showToast are stable helpers

  const onDrop = (e) => { e.preventDefault(); setDragging(false); importFile(e.dataTransfer.files?.[0]); };
  const failedCount = orders.filter((o) => isFailed(o) && !o.retry).length; const noCourier = orders.filter(needsCourier); const savedCount = orders.filter((o) => o.created).length; const alreadyCount = orders.filter((o) => o.existing).length;
  // Each order is counted once: created, failed, or ready to try again
  // Why the failed orders failed, grouped (digits and quoted values collapsed), so thousands of failures read as a few causes.
  const reasons = useMemo(() => {
    const counts = new Map();
    for (const o of orders.filter(isFailed)) for (const text of [...o.errors, ...(o.failure ? [o.failure] : [])]) { const key = text.replace(/"[^"]*"/g, '"…"').replace(/\d{3,}/g, '#'); counts.set(key, (counts.get(key) || 0) + 1); }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  }, [orders]);
  const unassignedCount = orders.filter(isFailed).length; // rows for the re-upload file
  const [view, setView] = useState('all');
  const groupOf = (o) => (o.created ? (o.unassigned ? 'nocourier' : o.awb ? 'booked' : 'created') : isFailed(o) && !o.retry ? 'failed' : 'ready');
  const groups = { all: orders.length, created: 0, booked: 0, nocourier: 0, failed: 0, ready: 0 }; for (const o of orders) groups[groupOf(o)] += 1;
  const shownView = groups[view] ? view : 'all';
  const { items: pageOrders, pager } = useClientPages(shownView === 'all' ? orders : orders.filter((o) => groupOf(o) === shownView), 'bulk-results', { resetKey: `${fileName}|${shownView}` });

  return (
    <div style={{ flex: 1, padding: embedded ? 0 : mobile ? '14px 12px 42px' : '18px 28px 48px' }}>
      <div style={{ ...CARD, padding: mobile ? 17 : 22 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 18, flexWrap: 'wrap' }}>
          <div>
            <div style={{ color: T.TEXT, fontSize: 17, fontWeight: 780 }}>Bulk Order Management</div>
            <p style={{ margin: '6px 0 0', maxWidth: 680, color: T.TEXT_SECONDARY, fontSize: 13.5, lineHeight: 1.55 }}>Upload and track NEXGO bulk orders efficiently. Each sheet can include up to {MAX_ORDERS.toLocaleString('en-IN')} orders, with repeated order numbers used for multiple products.</p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <a href="/bulk-order-template.xlsx" download="NEXGO bulk upload.xlsx" style={{ minHeight: 36, display: 'inline-flex', alignItems: 'center', padding: '0 13px', border: `1px solid ${T.INPUT_BORDER}`, borderRadius: 9, color: T.TEXT, background: T.SURFACE, textDecoration: 'none', fontSize: 12.5, fontWeight: 750 }}>Download template (Excel)</a>
            <Action onClick={() => saveRows([TEMPLATE_HEADERS, ...TEMPLATE_SAMPLE_ROWS], 'NEXGO bulk upload', 'csv')}>Download template (CSV)</Action>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr 1fr' : 'repeat(5,minmax(0,1fr))', gap: 12, marginTop: 18 }}>
          <SummaryCard label="Total uploads" value={fileName ? 1 : 0} tone="#3877fc" icon="⇧" />
          <SummaryCard label="Total orders" value={orders.length} tone="#3B82F6" icon="□" />
          <SummaryCard label={alreadyCount ? `Saved (${alreadyCount} were already in NEXGO)` : 'Saved orders'} value={savedCount} tone="#22C55E" icon="✓" />
          <SummaryCard label={noCourier.length ? 'Saved, no courier yet' : 'Booked with a courier'} value={noCourier.length || orders.filter((o) => o.awb).length} tone={noCourier.length ? '#F59E0B' : '#3877fc'} icon={noCourier.length ? '!' : '➜'} />
          <SummaryCard label="Not saved (fix the sheet)" value={failedCount + validOrders.length} tone="#EF4444" icon="×" />
        </div>

        {!!orders.length && validOrders.length > 0 && !creating && !loading && <div style={{ marginTop: 14, padding: '10px 13px', borderRadius: 9, background: `${T.GREEN}12`, color: T.TEXT, fontSize: 13, lineHeight: 1.5 }}><b>{validOrders.length} order{validOrders.length === 1 ? ' was' : 's were'} not created.</b> Orders with problems have an <b>Edit</b> button — fixing there saves and creates the order in one step. Or click “Create {validOrders.length} order{validOrders.length === 1 ? '' : 's'}” above to try again.</div>}
        {(result?.queued || 0) > 0 && <div role="status" style={{ marginTop: 12, padding: '10px 13px', borderRadius: 9, background: '#FFF7E0', border: '1px solid #E0B24A', color: '#6B4A00', fontSize: 12.5, lineHeight: 1.6 }}><b>{result.queued} order{result.queued === 1 ? ' is' : 's are'} saved but NOT booked yet.</b> Courier booking is paused or still running. They stay in the queue and book automatically; you do not need to upload again. {result.booked} of {result.created} created order{result.created === 1 ? ' is' : 's are'} booked so far. Check Track for the AWBs.</div>}
        {failedCount > 0 && <div style={{ marginTop: 12, padding: '10px 13px', borderRadius: 9, background: `${T.RED}0D`, fontSize: 12.5, lineHeight: 1.6 }}><b style={{ color: T.RED }}>Why {failedCount} order{failedCount === 1 ? ' was' : 's were'} not saved</b>{reasons.map(([text, n]) => <div key={text} style={{ color: T.TEXT_SECONDARY }}><b style={{ color: T.TEXT }}>{n}</b> × {text}</div>)}</div>}
        {noCourier.length > 0 && <div role="status" style={{ marginTop: 12, padding: '10px 13px', borderRadius: 9, background: '#FFF7E0', border: '1px solid #E0B24A', color: '#6B4A00', fontSize: 12.5, lineHeight: 1.6 }}><b>{noCourier.length} order{noCourier.length === 1 ? ' is' : 's are'} saved but no courier took {noCourier.length === 1 ? 'it' : 'them'}.</b> Do not upload {noCourier.length === 1 ? 'it' : 'them'} again: assign a courier in Track &gt; Ready to ship.{[...noCourier.reduce((m, o) => { const k = o.failure.replace('Order saved, but no courier yet: ', ''); return m.set(k, (m.get(k) || 0) + 1); }, new Map())].sort((x, y) => y[1] - x[1]).slice(0, 4).map(([text, n]) => <div key={text}><b>{n}</b> × {text}</div>)}</div>}
        {warehouses && !warehouses.length && <div style={{ marginTop: 18 }}><Action onClick={() => nav('warehouse')}>Add a pickup warehouse first</Action></div>}
        {warehouses?.length > 0 && <div style={{ marginTop: 16, fontSize: 12.5, color: T.TEXT_SECONDARY, lineHeight: 1.7 }}><b style={{ color: T.TEXT }}>Your warehouse IDs</b> (use in the Warehouse ID column): {warehouses.filter((w) => w.is_active !== false).map((w) => <span key={w.id} style={{ display: 'inline-block', margin: '0 8px 0 0' }}><code style={{ fontFamily: T.MONO, fontWeight: 700, color: T.TEXT }}>{w.warehouse_code}</code> {w.name}</span>)}</div>}

        {!creating && !loading && (
          <div style={{ marginTop: 12, padding: '11px 13px', borderRadius: 9, border: `1px solid ${T.BORDER}`, fontSize: 13, lineHeight: 1.6 }}>
            <b style={{ color: T.TEXT }}>When the file is uploaded, the orders are created straight away. Then:</b>
            {[['none', 'Keep them in Track > Ready to ship so I choose the courier myself (recommended)'], ['auto', 'Assign couriers automatically by my courier priority (Settings > Courier rules)'], ['one', 'Use one courier for all']].map(([id, text]) => (
              <label key={id} style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 4, cursor: 'pointer', color: T.TEXT_SECONDARY }}><input type="radio" name="assign-mode" checked={assignMode === id} onChange={() => setAssignMode(id)} />{text}</label>
            ))}
            {assignMode === 'one' && (
              <select aria-label="Courier" value={courierPick} onChange={(e) => setCourierPick(e.target.value)} style={{ marginTop: 8, height: 36, minWidth: 260, border: `1px solid ${T.INPUT_BORDER}`, borderRadius: 8, background: T.SURFACE, color: T.TEXT, padding: '0 10px', fontSize: 13 }}>
                <option value="">{courierOptions === null ? 'Loading your couriers…' : courierOptions.length ? 'Select a courier' : 'No courier is enabled for your account'}</option>
                {(courierOptions || []).map((o) => <option key={`${o.code}:${o.service_code}`} value={`${o.code}:${o.service_code}`}>{o.name} · {o.display_name}</option>)}
              </select>
            )}
          </div>
        )}
        <div
          role="button" tabIndex={0}
          onClick={() => !loading && inputRef.current?.click()}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') inputRef.current?.click(); }}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          style={{ marginTop: 18, padding: mobile ? '26px 14px' : '34px 20px', textAlign: 'center', borderRadius: 12, border: `1.5px dashed ${dragging ? T.ACCENT : T.INPUT_BORDER}`, background: dragging ? 'rgba(56,119,252,.07)' : T.SURFACE_SOFT, cursor: loading ? 'wait' : 'pointer' }}
        >
          <b style={{ display: 'block', color: T.TEXT, fontSize: 14 }}>{loading ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Spinner size={15} />{progress || 'Reading and validating…'}</span> : 'Drop your order file here, or click to browse'}</b>
          <span style={{ display: 'block', marginTop: 5, color: T.TEXT_MUTED, fontSize: 12.5 }}>{fileName && !loading ? fileName : '.xlsx, .xls or .csv · up to 5 MB · NEXGO bulk upload format'}</span>
          <input ref={inputRef} type="file" accept=".xlsx,.xls,.csv" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; importFile(f); }} />
        </div>
      </div>

      {!!orders.length && (
        <>
          <div style={{ margin: '18px 0 11px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 13, color: T.TEXT_SECONDARY }}>
              <span>Total <b style={{ color: T.TEXT }}>{orders.length}</b></span>
              <span>Saved <b style={{ color: T.GREEN }}>{savedCount}</b></span>
              {noCourier.length > 0 && <span>of these without a courier <b style={{ color: '#8A5A00' }}>{noCourier.length}</b></span>}
              <span>Not saved <b style={{ color: failedCount ? T.RED : T.TEXT }}>{failedCount + validOrders.length}</b></span>
            </div>
            <div style={{ display: 'flex', gap: 9, flexWrap: 'wrap' }}>
              {unassignedCount > 0 && ['xlsx', 'csv'].map((fmt) => <Action key={fmt} onClick={() => { const n = downloadFailedOrders(orders, fileName, fmt); showToast(`${n} failed order${n === 1 ? '' : 's'} saved as ${fmt === 'xlsx' ? 'Excel' : 'CSV'}. Correct the errors and upload the file again.`); }}>⬇ Orders to fix ({fmt === 'xlsx' ? 'Excel' : 'CSV'})</Action>)}
              {failedCount > 0 && ['xlsx', 'csv'].map((fmt) => <Action key={fmt} onClick={() => downloadErrorReport(orders, fileName, fmt)}>Error report ({fmt === 'xlsx' ? 'Excel' : 'CSV'})</Action>)}
              {result?.created > 0 && <Action primary onClick={() => nav('shipments')}>{assignMode === 'none' ? 'Go to Track > Ready to ship' : 'Go to Track'}</Action>}
              {(validOrders.length > 0 || creating) && <Action primary disabled={!validOrders.length || creating} onClick={() => createOrders()}>{creating ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Spinner size={13} />{progress || 'Creating orders…'}</span> : `Create ${validOrders.length} order${validOrders.length === 1 ? '' : 's'}`}</Action>}
            </div>
          </div>

          <div role="tablist" aria-label="Orders in this file" style={{ display: 'flex', gap: 7, flexWrap: 'wrap', marginBottom: 10 }}>
            {[['all', 'All'], ['failed', 'Not saved'], ['nocourier', 'Saved, no courier'], ['created', 'Saved'], ['booked', 'Booked'], ['ready', 'Not saved yet']].filter(([id]) => id === 'all' || groups[id]).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={shownView === id} onClick={() => setView(id)} style={{ height: 32, padding: '0 12px', borderRadius: 99, border: `1px solid ${shownView === id ? T.NAVY : T.BORDER}`, background: shownView === id ? T.NAVY : T.SURFACE, color: shownView === id ? '#fff' : T.TEXT, fontSize: 12.5, fontWeight: 720, cursor: 'pointer' }}>{label} {groups[id].toLocaleString('en-IN')}</button>)}
          </div>
          <div style={{ display: 'grid', gap: 10 }}>
            {pageOrders.map((o) => {
              const bad = o.errors.length || o.failure;
              const status = o.unassigned ? ['Saved, no courier', '#8A5A00'] : o.already ? ['Already booked', T.GREEN] : o.existing ? ['Already in NEXGO', T.GREEN] : o.created ? [o.awb ? 'Booked' : 'Saved', T.GREEN] : bad ? ['Not saved', T.RED] : ['Ready', T.ACCENT];
              return (
                <div key={o.orderNumber || o.lines[0]} style={{ ...CARD, padding: mobile ? 14 : 16, borderColor: bad ? `${T.RED}80` : 'var(--nx-glass-border)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <b style={{ color: T.TEXT, fontSize: 14 }}>{o.orderNumber || 'Missing order number'}</b>
                        <span style={{ padding: '3px 7px', borderRadius: 99, fontSize: 10.5, fontWeight: 800, color: status[1], background: `${status[1]}14` }}>{status[0]}</span>
                        <span style={{ color: T.TEXT_MUTED, fontSize: 11.5 }}>row{o.lines.length > 1 ? 's' : ''} {o.lines.join(', ')}</span>
                      </div>
                      <div style={{ marginTop: 5, color: T.TEXT_SECONDARY, fontSize: 12.5 }}>
                        {o.customerName || 'Customer missing'} · {o.city ? `${o.city}, ` : ''}{o.pincode || '—'} · {o.items.length} product{o.items.length === 1 ? '' : 's'} · {(o.weightG / 1000).toFixed(2)} kg
                        {o.located && <span style={{ color: T.GREEN }}> · location from pincode</span>}
                      </div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ color: T.TEXT_LABEL, fontSize: 13, fontWeight: 750 }}>{o.paymentMode === 'cod' ? `COD ${inr(o.codAmountPaise)}` : `Prepaid ${inr(o.subtotal)}`}</div>
                      {o.created && !o.unassigned && !bad && <div style={{ marginTop: 3, color: o.awb ? T.GREEN : o.queued ? '#8A5A00' : T.TEXT_MUTED, fontSize: 11.5 }}>{o.awb ? `Booked · ${o.courier} · ${o.awb}` : o.queued ? 'Saved · waiting for courier booking (books automatically)' : 'In Track > Ready to ship'}</div>}
                    </div>
                  </div>
                  {bad && <><div style={{ marginTop: 10, padding: '9px 11px', borderRadius: 9, background: `${T.RED}0D`, color: T.RED, fontSize: 12.5, lineHeight: 1.5 }}>{o.failure || o.errors.join(' · ')}</div><button onClick={() => loadOrderForEdit(o)} style={{ marginTop: 8, padding: '6px 12px', borderRadius: 6, border: '1px solid var(--nx-border)', background: 'var(--nx-surface)', color: T.ACCENT, fontSize: 12, cursor: 'pointer' }}>Edit</button></>}
                </div>
              );
            })}
          </div>
          <div style={{ ...CARD, marginTop: 10 }}><Pagination {...pager} noun="orders" /></div>
        </>
      )}
      {editingOrder && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 100,
          background: 'rgba(0,0,0,0.5)', display: 'flex',
          alignItems: 'center', justifyContent: 'center', padding: 20
        }}>
          <div style={{
            background: 'var(--nx-surface)', border: '1px solid var(--nx-border)', borderRadius: 12,
            width: 'min(480px, 100%)', height: 'min(90vh, 640px)', display: 'flex', flexDirection: 'column', overflow: 'hidden'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 20px', borderBottom: '1px solid var(--nx-border)', flexShrink: 0 }}>
              <h3 style={{ margin: 0, color: 'var(--nx-text)', fontSize: 16 }}>Edit Order: {editingOrder.orderNumber}</h3>
              <button onClick={() => { if (!savingEdit) { setEditingOrder(null); setEditError(''); } }} style={{ border: 0, background: 'transparent', color: 'var(--nx-text-muted)', fontSize: 20, cursor: 'pointer' }}>×</button>
            </div>
            <div style={{ padding: '16px 20px', overflowY: 'auto', flex: 1, minHeight: 0 }}>
            {editError && <div role="alert" style={{ marginBottom: 12, padding: '9px 11px', borderRadius: 9, background: `${T.RED}0D`, color: T.RED, fontSize: 12.5, lineHeight: 1.5 }}>{editError}</div>}
            <div style={{ display: 'grid', gap: 10 }}>
              <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Customer Name *</label>
                <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.customerName} onChange={(e) => setEditForm({...editForm, customerName: e.target.value})} /></div>
              <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Phone *</label>
                <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.phone} onChange={(e) => setEditForm({...editForm, phone: e.target.value})} /></div>
              <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Alternate Phone</label>
                <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.alternatePhone} onChange={(e) => setEditForm({...editForm, alternatePhone: e.target.value})} /></div>
              <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Address Line 1 *</label>
                <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.address} onChange={(e) => setEditForm({...editForm, address: e.target.value})} /></div>
              <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Address Line 2 / Area</label>
                <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.address2} onChange={(e) => setEditForm({...editForm, address2: e.target.value})} /></div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Pincode *</label>
                  <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.pincode} onChange={(e) => setEditForm({...editForm, pincode: e.target.value})} maxLength={6} /></div>
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>City *</label>
                  <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.city} onChange={(e) => setEditForm({...editForm, city: e.target.value})} /></div>
              </div>
              <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>State *</label>
                <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.state} onChange={(e) => setEditForm({...editForm, state: e.target.value})} /></div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Landmark</label>
                  <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.landmark} onChange={(e) => setEditForm({...editForm, landmark: e.target.value})} /></div>
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Payment Mode</label>
                  <select style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.paymentMode} onChange={(e) => setEditForm({...editForm, paymentMode: e.target.value, codAmount: ''})}>
                    <option value="prepaid">Prepaid</option>
                    <option value="cod">COD</option>
                  </select>
                </div>
              </div>
              {editForm.paymentMode === 'cod' && <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>COD Amount (₹)</label>
                <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} type="number" value={editForm.codAmount} onChange={(e) => setEditForm({...editForm, codAmount: e.target.value})} /></div>}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Weight (g) *</label>
                  <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} type="number" value={editForm.weight} onChange={(e) => setEditForm({...editForm, weight: e.target.value})} /></div>
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Length (cm) *</label>
                  <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} type="number" value={editForm.length} onChange={(e) => setEditForm({...editForm, length: e.target.value})} /></div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Width (cm) *</label>
                  <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} type="number" value={editForm.width} onChange={(e) => setEditForm({...editForm, width: e.target.value})} /></div>
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Height (cm) *</label>
                  <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} type="number" value={editForm.height} onChange={(e) => setEditForm({...editForm, height: e.target.value})} /></div>
              </div>
            </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 10, padding: '14px 20px', borderTop: '1px solid var(--nx-border)', flexShrink: 0 }}>
              <button onClick={() => { setEditingOrder(null); setEditError(''); }} disabled={savingEdit} style={{ padding: '8px 16px', border: '1px solid var(--nx-border)', borderRadius: 6, background: 'var(--nx-surface)', color: 'var(--nx-text)', cursor: savingEdit ? 'not-allowed' : 'pointer' }}>Cancel</button>
              <button onClick={saveEditOrder} disabled={savingEdit} style={{ padding: '8px 16px', border: '0', borderRadius: 6, background: 'var(--nx-brand-grad)', color: '#fff', cursor: savingEdit ? 'not-allowed' : 'pointer', opacity: savingEdit ? 0.65 : 1, display: 'inline-flex', alignItems: 'center', gap: 8 }}>{savingEdit ? <><Spinner size={13} />Saving…</> : 'Save & Create Order'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
