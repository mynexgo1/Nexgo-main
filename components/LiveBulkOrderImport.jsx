'use client';

import { boxLooksWrong, volumetricG } from '@/lib/boxWeight';
import { assignInBatches } from '@/lib/assignBatches';
import { applyAssignmentResults, bookingSentence, summarizeBulk } from '@/lib/bulkOutcome';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { apiFetch, ApiError, isFundsMessage } from '@/lib/api';
import { useClientPages } from '@/lib/useClientPages';
import { Pagination, Spinner } from './Kit';
import { useAppState } from '@/lib/AppStateContext';
import { readRows, groupOrders, editedRow, payloadOf, failedRows, isFailed, needsCourier, failureReason } from '@/lib/bulkOrders.mjs';
import { TEMPLATE_HEADERS, TEMPLATE_SAMPLE_ROWS } from '@/lib/bulkTemplate.mjs';
import { saveRows } from '@/lib/exportFile';
import * as T from '@/lib/theme';

const CARD = { background: 'var(--nx-surface)', border: '1px solid var(--nx-border)', borderRadius: 10, boxShadow: '0 1px 2px rgba(20,44,66,.04), 0 8px 24px rgba(20,44,66,.045)' };
const MAX_ORDERS = 5000;
const MAX_ROWS = 20000;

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
  const { nav, showToast, setTrackHandoff } = useAppState();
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
      orderNumber: order.orderNumber || '',
      warehouseId: order.warehouseId || '',
      customerName: order.customerName || '',
      phone: order.phone || '',
      alternatePhone: order.alternatePhone || '',
      address: order.address || '',
      address2: order.address2 || '',
      landmark: order.landmark || '',
      city: order.city || '',
      state: order.state || '',
      pincode: order.pincode || '',
      weight: order.weightG > 0 ? order.weightG : '',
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
  const result = useMemo(() => summarizeBulk(orders), [orders]);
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
    if (!file || creating || loading || savingEdit) return;
    if (assignMode === 'one' && !courierPick) return showToast('Choose a courier before uploading.', 'error');
    if (!/\.(xlsx|xls|csv)$/i.test(file.name)) return showToast('Upload an .xlsx, .xls or .csv file.', 'error');
    if (file.size > 5 * 1024 * 1024) return showToast('Use a file smaller than 5 MB.', 'error');
    if (!warehouse) return showToast('Add a pickup warehouse first (Settings → Warehouse). Orders are picked up from your default warehouse.', 'error');
    setLoading(true); setOrders([]); setFileName(file.name);
    try {
      const productData = await apiFetch('/v1/products');
      const rows = readRows(XLSX.read(await file.arrayBuffer(), { type: 'array' }));
      if (!rows) throw new Error('No "Order number" column found. Start from the NEXGO template.');
      if (!rows.length) throw new Error('The sheet has headers but no order rows.');
      if (rows.length > MAX_ROWS) throw new Error(`Import up to ${MAX_ROWS} rows at a time.`);
      const grouped = groupOrders(rows, productData.items || []).map((o) => {
        const w = pickWarehouse(o, warehouses || [], warehouse);
        return w.error ? { ...o, warehouseId: '', errors: [...o.errors, w.error] } : { ...o, warehouseId: w.warehouse.id, whPincode: w.warehouse.pincode, whName: w.warehouse.name, whCode: w.warehouse.warehouse_code };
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
    // 50 orders per request (the server saves a whole request in one set-based transaction), 4 requests at a time: 5,000 orders = 100 requests, a few seconds.
    // Re-uploading the same file is safe: an order number that already exists comes back as { existing: true } and is counted as already in NEXGO.
    const chunks = []; for (let i = 0; i < validOrders.length; i += 50) chunks.push(validOrders.slice(i, i + 50));
    let finished = 0;
    const createWorker = async () => {
      while (chunks.length) {
        const chunk = chunks.shift();
        try {
          const res = await apiFetchPatient('/v1/orders/bulk', { method: 'POST', body: { orders: chunk.map(payloadOf) } });
          chunk.forEach((o, k) => {
            const r = res.results?.find((x) => x.index === k);
            outcome.set(o.orderNumber, r?.ok
              ? { created: true, orderId: r.id, existing: !!r.existing, failure: undefined, retry: false }
              : { failure: r?.error || 'Not created', retry: false });
          });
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
        // A submission may have failed before the server accepted it. Do not
        // promise automatic booking when the queue status is unknown.
        results = made.map((o) => ({ orderId: o.orderId, ok: false, error: `Booking unconfirmed. ${error instanceof ApiError ? error.message : 'Connection lost.'} Check Track before retrying.` }));
      }
      // Sent for booking but no answer (courier booking paused, worker busy, progress unreadable): SAVED and waiting, never reported as booked (lib/bulkOutcome.js, UX-008).
      const merged = applyAssignmentResults(outcome, made.map((x) => x.orderId), results);
      outcome.clear(); for (const [k, v] of merged) outcome.set(k, v);
    }
    } finally { setProgress(''); setCreating(false); } // whatever happened above, the page never stays stuck on "Creating…"
    const next = all.map((o) => (outcome.has(o.orderNumber) ? { ...o, ...outcome.get(o.orderNumber) } : o));
    setOrders(next);
    const processed = next.filter((o) => outcome.has(o.orderNumber));
    const summary = summarizeBulk(processed);
    const { created, queued, booked, existing, saved } = summary;
    const failed = summary.failed;
    if (existing) showToast(`${saved - existing} new, ${existing} already in NEXGO. ${booked} booked, ${queued} queued.`);
    if (summary.refused || (created && !existing)) {
      if (assignMode === 'none') showToast(`${created} order${created === 1 ? '' : 's'} created. Choose couriers in Track > Ready to ship.`);
      else showToast(bookingSentence(summary), queued || summary.refused ? 'error' : 'success', queued || summary.refused ? 9000 : undefined);
    }
    const fundsStop = processed.find((o) => isFundsMessage(o.failure));
    if (fundsStop) showToast(fundsStop.failure, 'error', 8000); // debit limit reached or wallet empty: said plainly and left on screen longer
    else if (failed) showToast(`${failed} order${failed === 1 ? '' : 's'} not saved. Download “Orders to fix”, correct the cells and upload that file.`, 'error');
    return next; // callers (the one-click edit-save) read the outcome straight from here, no waiting for a re-render
  };

  // Submit only the corrected row through the same creation and courier flow.
  const saveEditOrder = async () => {
    if (!editingOrder || savingEdit || creating) return;
    if (assignMode === 'one' && !courierPick) {
      setEditError('Close this dialog and choose a courier before saving.');
      return;
    }
    const index = orders.indexOf(editingOrder);
    if (index < 0) return setEditError('The upload changed. Reopen the order to edit it.');
    const selected = warehouses?.find((w) => w.id === editForm.warehouseId);
    const fixed = editedRow(editingOrder, { ...editForm, warehouseId: selected?.id, whCode: selected?.warehouse_code }, orders);
    if (fixed.errors.length) return setEditError(fixed.errors.join(' · '));
    setEditError('');
    setSavingEdit(true);
    try {
      const updated = orders.slice();
      updated[index] = fixed;
      const next = await createOrders([fixed], updated);
      const saved = next?.[index];
      if (!saved?.created) {
        if (saved) setEditingOrder(saved);
        setEditError(saved?.failure || 'Could not save this order. Check the details and try again.');
        return;
      }
      setEditingOrder(null);
    } finally {
      setSavingEdit(false);
    }
  };

  const onDrop = (e) => { e.preventDefault(); setDragging(false); importFile(e.dataTransfer.files?.[0]); };
  const failedCount = orders.filter((o) => isFailed(o) && !o.retry).length; const noCourier = orders.filter(needsCourier); const savedCount = orders.filter((o) => o.created).length; const alreadyCount = orders.filter((o) => o.existing).length;
  // Each order is counted once: created, failed, or ready to try again
  // Why the failed orders failed, grouped (digits and quoted values collapsed), so thousands of failures read as a few causes.
  const reasons = useMemo(() => {
    const counts = new Map();
    for (const o of orders.filter(isFailed)) for (const text of [...o.errors, ...(o.failure ? [o.failure] : [])]) { const key = text.replace(/"[^"]*"/g, '"…"').replace(/\b\d{6,}\b/g, (n) => n === '500000' ? n : '#'); counts.set(key, (counts.get(key) || 0) + 1); }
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
        <p style={{ margin: '12px 0 0', color: T.TEXT_SECONDARY, fontSize: 12.5, lineHeight: 1.6 }}>Enter <b>Weight (g)</b> per unit or <b>Parcel weight (kg)</b> for the whole order. Parcel weight takes priority. Decimals are rounded to the nearest gram after totaling, up to 500 kg. Long addresses wrap to a second line, up to 200 characters each.</p>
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
          onClick={() => !loading && !creating && inputRef.current?.click()}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') inputRef.current?.click(); }}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          style={{ marginTop: 18, padding: mobile ? '26px 14px' : '34px 20px', textAlign: 'center', borderRadius: 12, border: `1.5px dashed ${dragging ? T.ACCENT : T.INPUT_BORDER}`, background: dragging ? 'rgba(56,119,252,.07)' : T.SURFACE_SOFT, cursor: loading ? 'wait' : 'pointer' }}
        >
          <b style={{ display: 'block', color: T.TEXT, fontSize: 14 }}>{loading ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Spinner size={15} />{progress || 'Reading and validating…'}</span> : 'Drop your order file here, or click to browse'}</b>
          <span style={{ display: 'block', marginTop: 5, color: T.TEXT_MUTED, fontSize: 12.5 }}>{fileName && !loading ? fileName : '.xlsx, .xls or .csv · up to 5 MB · NEXGO bulk upload format'}</span>
          <input ref={inputRef} disabled={creating || loading} type="file" accept=".xlsx,.xls,.csv" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; importFile(f); }} />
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
              {result.saved > 0 && <Action primary onClick={() => { setTrackHandoff({ tab: assignMode === 'none' ? 'ready' : 'all' }); nav('shipments'); }}>{assignMode === 'none' ? 'Go to Track > Ready to ship' : 'Go to Track'}</Action>}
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
                <div key={o.orderNumber ? `order-${o.orderNumber}` : `row-${o.lines[0]}`} style={{ ...CARD, padding: mobile ? 14 : 16, borderColor: bad ? `${T.RED}80` : 'var(--nx-glass-border)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <b style={{ color: T.TEXT, fontSize: 14 }}>{o.orderNumber || 'Missing order number'}</b>
                        <span style={{ padding: '3px 7px', borderRadius: 99, fontSize: 10.5, fontWeight: 800, color: status[1], background: `${status[1]}14` }}>{status[0]}</span>
                        <span style={{ color: T.TEXT_MUTED, fontSize: 11.5 }}>row{o.lines.length > 1 ? 's' : ''} {o.lines.join(', ')}</span>
                      </div>
                      <div style={{ marginTop: 5, color: T.TEXT_SECONDARY, fontSize: 12.5 }}>
                        {o.customerName || 'Customer missing'} · {o.city ? `${o.city}, ` : ''}{o.pincode || '—'} · {o.items.length} product{o.items.length === 1 ? '' : 's'} · {o.weightG > 0 ? `${(o.weightG / 1000).toFixed(3)} kg` : 'Check weight'}
                        {o.located && <span style={{ color: T.GREEN }}> · location from pincode</span>}
                      </div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ color: T.TEXT_LABEL, fontSize: 13, fontWeight: 750 }}>{o.paymentMode === 'cod' ? `COD ${inr(o.codAmountPaise)}` : `Prepaid ${inr(o.subtotal)}`}</div>
                      {o.created && !o.unassigned && !bad && <div style={{ marginTop: 3, color: o.awb ? T.GREEN : o.queued ? '#8A5A00' : T.TEXT_MUTED, fontSize: 11.5 }}>{o.awb ? `Booked · ${o.courier} · ${o.awb}` : o.queued ? 'Saved · waiting for courier booking (books automatically)' : 'In Track > Ready to ship'}</div>}
                    </div>
                  </div>
                  {bad && <div style={{ marginTop: 10, padding: '9px 11px', borderRadius: 9, background: `${T.RED}0D`, color: T.RED, fontSize: 12.5, lineHeight: 1.5 }}>{o.failure || o.errors.join(' · ')}</div>}
                  {!bad && o.dims && boxLooksWrong(o.weightG, volumetricG(...o.dims)) && <div role="note" style={{ marginTop: 12, padding: '12px 14px', borderRadius: 12, background: '#FFF7E0', border: '1px solid #E0B24A', color: '#6B4A00', fontSize: 12.5, lineHeight: 1.5 }}>Check the box size: {o.dims.map((d) => Math.round(d / 10)).join('×')} cm bills {(volumetricG(...o.dims) / 1000).toFixed(2)} kg for a {(o.weightG / 1000).toFixed(2)} kg parcel, so the courier charge is for {(volumetricG(...o.dims) / 1000).toFixed(2)} kg.</div>}
                  {o.created ? (
                    <Action onClick={() => { setTrackHandoff({ tab: 'all', q: o.awb || o.orderNumber }); nav('shipments'); }}>View in Track</Action>
                  ) : bad ? <Action disabled={creating || loading} onClick={() => loadOrderForEdit(o)}>Edit</Action> : null}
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
              <h3 style={{ margin: 0, color: 'var(--nx-text)', fontSize: 16 }}>Edit order · Row {editingOrder.lines[0]}</h3>
              <button onClick={() => { if (!savingEdit) { setEditingOrder(null); setEditError(''); } }} style={{ border: 0, background: 'transparent', color: 'var(--nx-text-muted)', fontSize: 20, cursor: 'pointer' }}>×</button>
            </div>
            <div style={{ padding: '16px 20px', overflowY: 'auto', flex: 1, minHeight: 0 }}>
            {editError && <div role="alert" style={{ marginBottom: 12, padding: '9px 11px', borderRadius: 9, background: `${T.RED}0D`, color: T.RED, fontSize: 12.5, lineHeight: 1.5 }}>{editError}</div>}
            <div style={{ display: 'grid', gap: 10 }}>
              <label style={{ fontSize: 12, color: T.TEXT_SECONDARY }}>Order number *
                <input style={{ width: '100%', padding: 8, border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.orderNumber} onChange={(e) => setEditForm({ ...editForm, orderNumber: e.target.value })} />
              </label>
              <label style={{ fontSize: 12, color: T.TEXT_SECONDARY }}>Pickup warehouse *
                <select style={{ width: '100%', padding: 8, border: '1px solid var(--nx-border)', borderRadius: 6 }} value={editForm.warehouseId} onChange={(e) => setEditForm({ ...editForm, warehouseId: e.target.value })}>
                  <option value="">Select a pickup warehouse</option>
                  {(warehouses || []).map((w) => <option key={w.id} value={w.id}>{w.warehouse_code} · {w.name}</option>)}
                </select>
              </label>
              <div style={{ fontSize: 12.5, color: T.TEXT_SECONDARY }}>{assignMode === 'none' ? 'Save to Track > Ready to ship.' : assignMode === 'auto' ? 'Saving will request courier assignment using your priority list.' : 'Saving will request booking with the selected courier.'}</div>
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
                <div><label style={{ fontSize: 12, color: 'var(--nx-text-muted)' }}>Parcel weight (g) *</label>
                  <input style={{ width: '100%', padding: '8px', border: '1px solid var(--nx-border)', borderRadius: 6 }} type="number" step="any" min="0" max="500000" value={editForm.weight} onChange={(e) => setEditForm({...editForm, weight: e.target.value})} /></div>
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
              <button onClick={saveEditOrder} disabled={savingEdit} style={{ padding: '8px 16px', border: '0', borderRadius: 6, background: 'var(--nx-brand-grad)', color: '#fff', cursor: savingEdit ? 'not-allowed' : 'pointer', opacity: savingEdit ? 0.65 : 1, display: 'inline-flex', alignItems: 'center', gap: 8 }}>{savingEdit ? <><Spinner size={13} />{progress || 'Saving…'}</> : 'Save & Create Order'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
