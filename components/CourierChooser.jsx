'use client';

import { assignInBatches } from '@/lib/assignBatches';
import { assignSentence } from '@/lib/batchSteps';
import { useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch, ApiError, bookingErrorToast, isFundsMessage } from '@/lib/api';
import { useAppState } from '@/lib/AppStateContext';
import * as T from '@/lib/theme';
import { Btn } from './Kit';
import { priceParts } from '@/lib/priceParts';
import { boxLooksWrong, cheapestAtRealWeight, volumetricG } from '@/lib/boxWeight';
import BoxWeightNote from './BoxWeightNote';

const CARD = { background: 'var(--nx-surface)', border: '1px solid var(--nx-border)', borderRadius: 12, boxShadow: '0 1px 2px rgba(20,44,66,.04), 0 10px 28px rgba(20,44,66,.055)' };
const inr = (rupees) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(rupees || 0));
const days = (t) => (t.minDays === t.maxDays ? `${t.minDays} day${t.minDays === 1 ? '' : 's'}` : `${t.minDays}–${t.maxDays} days`);

// Assigns couriers in small parallel batches (lib/assignBatches.js): each order is a live booking call of several seconds, and a request
// that runs longer than 60 seconds is cut off by the proxy. `courier` = { providerCode, serviceCode? } books every order with that courier
// only; without it the seller's priority list decides.
export async function assignCouriers(orderIds, showToast, reload, courier) {
  const results = await assignInBatches(orderIds, { courier }); // progress is shown by the card on every page (components/JobProgressHost.jsx)
  const assigned = results.filter((r) => r.ok && !r.already).length; const already = results.filter((r) => r.already).length; const failed = results.length - assigned - already;
  const firstError = results.find((x) => !x.ok)?.error || '';
  const said = assignSentence({ assigned, failed, already, waiting: results.waiting || 0, stalled: results.stalled, confirming: results.confirming, firstError });
  showToast(said.text, said.tone, said.tone === 'error' ? 8000 : undefined);
  await reload();
}

// Shown on Track while a queued assignment batch is still being booked in the background (also after a page refresh).
export function ActiveAssignBanner({ onFinished }) {
  const [batch, setBatch] = useState(null);
  const had = useRef(false);
  useEffect(() => {
    let live = true; let timer;
    const tick = async () => {
      try {
        const r = await apiFetch('/v1/shipments/assign-batch/active');
        if (!live) return;
        if (had.current && !r.batch) onFinished?.(); // it just finished: refresh the list
        had.current = !!r.batch;
        setBatch(r.batch);
      } catch { /* the next poll tries again */ }
      if (live) timer = setTimeout(tick, 3000);
    };
    tick();
    return () => { live = false; clearTimeout(timer); };
  }, [onFinished]);
  if (!batch) return null;
  const done = batch.assigned + batch.failed;
  return (
    <div role="status" style={{ marginBottom: 12, padding: '10px 14px', borderRadius: 10, background: '#EAF1FF', border: '1px solid #BBD0FF', color: '#1E3A8A', fontSize: 13, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
      <b>{batch.paused > 0 ? 'Courier booking is paused' : batch.stalled ? 'Background processing is delayed: your orders are saved' : 'Assigning couriers in the background'}</b>
      <span>{batch.paused > 0 ? `${batch.paused} order${batch.paused === 1 ? ' is' : 's are'} saved and will be booked automatically when it resumes (${done} of ${batch.total} done).` : `${done} of ${batch.total} done${batch.failed ? ` · ${batch.failed} could not be assigned` : ''}. You can keep working or leave this page.`}</span>
      <span style={{ flex: '0 0 120px', height: 6, borderRadius: 3, background: '#D4E2FF' }}><span style={{ display: 'block', height: '100%', width: `${Math.round((done / batch.total) * 100)}%`, borderRadius: 3, background: '#3877fc' }} /></span>
    </div>
  );
}

const Overlay = ({ onClose, children }) => (
  <div role="dialog" aria-modal="true" onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(11,31,68,.45)', display: 'grid', placeItems: 'center', padding: 16 }}>
    <div onClick={(e) => e.stopPropagation()} style={{ ...CARD, width: 'min(760px, 100%)', maxHeight: '88vh', overflow: 'auto', padding: '28px 30px', borderRadius: 16 }}>{children}</div>
  </div>
);

// One order: live rates for its own lane, the seller picks. Nothing is pre-selected.
function SingleOrder({ order, onClose, onDone, onEdit, busy, setBusy }) {
  const { showToast, nav } = useAppState();
  const [state, setState] = useState({ loading: true, quotes: [], unavailable: [], error: '' });
  const [pick, setPick] = useState('');
  const [warehouses, setWarehouses] = useState(null);
  const [warehouseId, setWarehouseId] = useState(order.warehouse_id || '');
  const [warehouseRetry, setWarehouseRetry] = useState(0);
  const [warehouseSaving, setWarehouseSaving] = useState(false);
  const [warehouseError, setWarehouseError] = useState('');
  const canUseWarehouse = Array.isArray(warehouses) && warehouses.some((w) => w.id === warehouseId);
  const selectedWarehouse = Array.isArray(warehouses) ? warehouses.find((w) => w.id === warehouseId) : null;

  useEffect(() => {
    let live = true;
    apiFetch('/v1/warehouses')
      .then((x) => {
        if (!live) return;
        const items = (x.items || []).filter((w) => w.is_active !== false);
        setWarehouses(items);
        if (!order.warehouse_id) setWarehouseId((items.find((w) => w.is_default) || items[0])?.id || '');
      })
      .catch(() => { if (live) setWarehouses(false); });
    return () => { live = false; };
  }, [order.warehouse_id, warehouseRetry]);

  useEffect(() => {
    if (!canUseWarehouse) return undefined;
    let live = true;
    apiFetch('/v1/shipping/quotes', { method: 'POST', body: { orderId: order.id } })
      .then((x) => live && setState({ loading: false, billedG: x.chargeableWeightG || 0, quotes: x.quotes || [], unavailable: x.unavailable || [], error: (x.quotes || []).length ? '' : 'No courier can take this order for this pincode, weight and payment mode.' }))
      .catch((e) => live && setState({ loading: false, quotes: [], unavailable: [], error: e instanceof ApiError ? e.message : 'Courier rates could not be loaded.' }));
    return () => { live = false; };
  }, [order, warehouseId, canUseWarehouse]);

  const changeWarehouse = async (nextId) => {
    if (!nextId || nextId === warehouseId || warehouseSaving || busy) return;
    setWarehouseSaving(true);
    setWarehouseError('');
    try {
      await apiFetch(`/v1/orders/${order.id}/warehouse`, { method: 'PATCH', body: { warehouseId: nextId } });
      setState({ loading: true, quotes: [], unavailable: [], error: '' });
      setPick('');
      setWarehouseId(nextId);
    } catch (e) {
      setWarehouseError(e instanceof ApiError ? e.message : 'Pickup warehouse could not be changed.');
    } finally { setWarehouseSaving(false); }
  };

  const chosen = state.quotes.find((q) => `${q.provider.code}:${q.service.code}` === pick);
  const book = async () => {
    if (busy || !chosen) return;
    setState((s) => ({ ...s, refusal: null, pausedChoice: null }));
    setBusy(true);
    try {
      await apiFetch(`/v1/orders/${order.id}/state`, { method: 'PATCH', body: { state: 'ready_to_ship' } });
      const r = await apiFetch('/v1/shipments/book', { method: 'POST', headers: { 'Idempotency-Key': `book-${order.id}-${chosen.provider.code}-${chosen.service.code}` }, body: { orderId: order.id, providerCode: chosen.provider.code, serviceCode: chosen.service.code } });
      showToast(`Booked with ${chosen.provider.name}${r?.shipment?.awb ? ` · AWB ${r.shipment.awb}` : ''}`);
      onDone();
    } catch (e) {
      const reason = e instanceof ApiError ? e.message : 'Booking failed';
      // Courier booking is paused (the courier network's own balance is used up): do not just refuse, offer to keep the order and book it by itself later.
      if (/courier booking is paused/i.test(reason)) setState((st) => ({ ...st, pausedChoice: { providerCode: chosen.provider.code, serviceCode: chosen.service.code, name: chosen.provider.name } }));
      else { setState((s) => ({ ...s, refusal: reason })); bookingErrorToast(e instanceof ApiError ? e : new Error(reason), showToast); }
      // 422 = this courier cannot take this parcel: move it to the "not available" list with the reason, so it is not tried again.
      if (e instanceof ApiError && e.status === 422) {
        setState((s) => ({ ...s, quotes: s.quotes.filter((q) => q !== chosen), unavailable: [...s.unavailable, { ...chosen, reason }], refusal: `${chosen.provider.name} ${chosen.service.name} could not take this parcel. ${reason}${/choose another courier.?$/i.test(reason) ? "" : " Choose another courier."}` }));
        setPick('');
      }
    } finally { setBusy(false); }
  };

  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
        <div>
          <b style={{ fontSize: 16, color: T.TEXT }}>Choose a courier</b>
          <div style={{ fontSize: 12.5, color: T.TEXT_MUTED, marginTop: 3 }}>{order.order_number} · {order.customer_city || ''} {order.customer_pincode} · {(Number(order.total_weight_g) / 1000).toFixed(2)} kg{state.billedG > Number(order.total_weight_g) ? ` (billed ${(state.billedG / 1000).toFixed(2)} kg by box size)` : ''} · {order.payment_mode === 'cod' ? `COD ${inr(Number(order.cod_amount_paise || 0) / 100)}` : 'Prepaid'}{selectedWarehouse?.name || order.warehouse_name ? ` · from ${selectedWarehouse?.name || order.warehouse_name}` : ''}</div>
        </div>
        <Btn small disabled={busy} onClick={onClose}>Close</Btn>
      </div>
      <label style={{ display: 'grid', gap: 6, marginTop: 16, color: T.TEXT_SECONDARY, fontSize: 12.5, fontWeight: 700 }}>
        Pickup warehouse
        <select aria-label="Pickup warehouse" value={warehouseId} disabled={busy || warehouseSaving || !warehouses?.length} onChange={(e) => changeWarehouse(e.target.value)} style={{ height: 38, width: '100%', border: `1px solid ${T.INPUT_BORDER}`, borderRadius: 8, background: T.SURFACE, color: T.TEXT, padding: '0 10px', fontSize: 13 }}>
          <option value="" disabled>{warehouses === null ? 'Loading warehouses…' : warehouses === false ? 'Warehouses unavailable' : warehouses.length ? 'Select a pickup warehouse' : 'No active pickup warehouse'}</option>
          {(warehouses || []).map((w) => <option key={w.id} value={w.id}>{w.name} · {w.city}, {w.pincode}</option>)}
        </select>
        <small style={{ color: T.TEXT_MUTED, fontSize: 11.5, fontWeight: 400 }}>Courier rates refresh for the selected pickup location.</small>
        {warehouseSaving && <small role="status" style={{ color: T.TEXT_MUTED }}>Updating warehouse and refreshing courier rates…</small>}
      </label>
      {warehouses === false && <div role="alert" style={{ marginTop: 8, fontSize: 12.5, color: T.RED }}>Could not load pickup warehouses. <Btn small onClick={() => { setWarehouses(null); setWarehouseRetry((n) => n + 1); }}>Retry</Btn></div>}
      {warehouses?.length === 0 && <div style={{ marginTop: 8, fontSize: 12.5, color: T.RED }}>Add an active pickup warehouse in Settings before booking. <Btn small onClick={() => nav('warehouse')}>Manage warehouses</Btn></div>}
      {Array.isArray(warehouses) && warehouseId && !canUseWarehouse && <div role="alert" style={{ marginTop: 8, fontSize: 12.5, color: T.RED }}>The current pickup warehouse is inactive. Select an active warehouse before booking.</div>}
      {warehouseError && <div role="alert" style={{ marginTop: 8, fontSize: 12.5, color: T.RED }}>{warehouseError}</div>}
      {!state.loading && <BoxWeightNote deadG={order.total_weight_g} billedG={state.billedG} lengthMm={order.package_length_mm} widthMm={order.package_width_mm} heightMm={order.package_height_mm} cheapestAtDead={cheapestAtRealWeight(state.quotes)} action={onEdit && <Btn small disabled={busy} onClick={() => onEdit(order)}>Edit order</Btn>} />}
      {state.loading && canUseWarehouse && <div style={{ padding: 22, textAlign: 'center', fontSize: 13, color: T.TEXT_MUTED }}>Fetching live courier rates…</div>}
      {!canUseWarehouse && !warehouseId && <div role="status" style={{ marginTop: 14, fontSize: 13, color: T.TEXT_MUTED }}>Select a pickup warehouse to see courier rates.</div>}
      {state.error && <div style={{ marginTop: 14, padding: 12, fontSize: 13, color: T.RED, border: `1px dashed ${T.BORDER}`, borderRadius: 9 }}>{state.error}</div>}
      {state.refusal && <div role="alert" style={{ marginTop: 14, padding: 12, fontSize: 13, color: T.RED, border: `1px solid ${T.RED}`, borderRadius: 9, lineHeight: 1.45 }}>{state.refusal}</div>}
      <div style={{ display: 'grid', gap: 12, marginTop: 20 }}>
        {state.quotes.map((q) => {
          const key = `${q.provider.code}:${q.service.code}`; const on = pick === key;
          return (
            <label key={key} style={{ display: 'flex', gap: 14, alignItems: 'center', padding: '16px 18px', borderRadius: 12, cursor: 'pointer', border: `1px solid ${on ? T.NAVY : T.BORDER}`, background: on ? 'rgba(56,119,252,.09)' : T.SURFACE }}>
              <input type="radio" disabled={busy} name="courier" checked={on} onChange={() => { setPick(key); setState((s) => ({ ...s, pausedChoice: null, refusal: null })); }} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <b style={{ display: 'block', fontSize: 13.5, color: T.TEXT }}>{q.provider.name} <span style={{ fontWeight: 500, color: T.TEXT_SECONDARY }}>{q.service.name.replace(new RegExp(`^${q.provider.name}\\s*`, 'i'), '') || 'Standard'}</span></b>
                <small style={{ color: T.TEXT_MUTED }}>{days(q.tat)} · {q.service.type === 'air' || q.service.type === 'express' ? 'Air' : 'Surface'}{q.tags?.includes('cheapest') ? ' · Cheapest' : ''}{q.tags?.includes('fastest') ? ' · Fastest' : ''}</small>
              </span>
              <span style={{ textAlign: 'right' }}><b style={{ fontSize: 14.5, color: T.TEXT }}>{inr(q.price.totalWithGst)}</b><small style={{ display: 'block', color: T.TEXT_MUTED }}>{priceParts(q.price)}</small></span>
            </label>
          );
        })}
      </div>
      {state.unavailable.length > 0 && (
        <details style={{ marginTop: 12, fontSize: 12.5, color: T.TEXT_SECONDARY }}>
          <summary style={{ cursor: 'pointer' }}>{state.unavailable.length} courier{state.unavailable.length === 1 ? '' : 's'} not available for this order</summary>
          {state.unavailable.map((u, i) => <div key={i} style={{ marginTop: 5 }}><b style={{ color: T.TEXT }}>{u.provider.name} {u.service.name}</b>: {u.reason}</div>)}
        </details>
      )}
      {state.pausedChoice && (
        <div role="alert" style={{ marginTop: 14, padding: 12, borderRadius: 9, background: '#FFF7E0', border: '1px solid #E0B24A', color: '#6B4A00', fontSize: 13, lineHeight: 1.5 }}>
          <b>Courier booking is paused right now.</b> Nothing was charged. You can keep this order and have it booked with {state.pausedChoice.name} automatically as soon as booking resumes.
          <div style={{ marginTop: 8 }}><Btn small primary loading={busy} onClick={async () => { setBusy(true); try { await assignCouriers([order.id], showToast, onDone, { providerCode: state.pausedChoice.providerCode, serviceCode: state.pausedChoice.serviceCode }); } catch (e) { showToast(e instanceof ApiError ? e.message : 'Could not save the order for automatic booking.', 'error'); } finally { setBusy(false); } }}>Keep it and book automatically</Btn></div>
        </div>
      )}
      <div style={{ display: 'flex', gap: 12, marginTop: 24, flexWrap: 'wrap' }}>
        <Btn primary loading={busy} disabled={!chosen || warehouseSaving || !canUseWarehouse} onClick={book}>{busy ? 'Booking…' : chosen ? `Book with ${chosen.provider.name} · ${inr(chosen.price.totalWithGst)}` : 'Select a courier to book'}</Btn>
        <Btn loading={busy} disabled={warehouseSaving || !canUseWarehouse} onClick={async () => { setBusy(true); try { await assignCouriers([order.id], showToast, async () => onDone()); } catch (e) { showToast(e instanceof ApiError ? e.message : 'The order could not be queued. Please try again.', 'error'); } finally { setBusy(false); } }}>Let NEXGO pick by my courier priority</Btn>
      </div>
      <div style={{ marginTop: 10, fontSize: 12, color: T.TEXT_MUTED }}>Booking charges your wallet the total shown, GST included, and creates one AWB.</div>
    </>
  );
}

// Several orders: either the seller's own priority list (Settings > Courier rules) or one courier the seller picks for all of them.
function ManyOrders({ orders, onClose, onDone, busy, setBusy }) {
  const { showToast, nav } = useAppState();
  const [options, setOptions] = useState(null);
  const [retry, setRetry] = useState(0);
  const [mode, setMode] = useState('auto');
  const [courier, setCourier] = useState('');
  const [warehouses, setWarehouses] = useState(null);
  const [warehouseLoadFailed, setWarehouseLoadFailed] = useState(false);
  const [warehouseRetry, setWarehouseRetry] = useState(0);
  const { orderIds, currentWarehouseId, selectedWarehouseIds } = useMemo(() => {
    const ids = [];
    const warehouseIds = new Set();
    for (const order of orders) {
      ids.push(order.id);
      warehouseIds.add(order.warehouse_id);
    }
    return {
      orderIds: ids,
      currentWarehouseId: warehouseIds.size === 1 ? warehouseIds.values().next().value || '' : '',
      selectedWarehouseIds: warehouseIds,
    };
  }, [orders]);
  const [warehouseId, setWarehouseId] = useState(currentWarehouseId);
  const warehouse = (warehouses || []).find((item) => item.id === warehouseId);
  useEffect(() => { let live = true; apiFetch('/v1/shipping/courier-options').then((x) => live && setOptions(x.items || [])).catch(() => live && setOptions(false)); return () => { live = false; }; }, [retry]);
  useEffect(() => {
    let live = true;
    apiFetch('/v1/warehouses').then((x) => {
      if (!live) return;
      const items = (x.items || []).filter((item) => item.is_active !== false);
      setWarehouses(items);
      setWarehouseLoadFailed(false);
      setWarehouseId((current) => items.some((item) => item.id === current) ? current : items.length === 1 ? items[0].id : '');
    }).catch(() => {
      if (!live) return;
      setWarehouses([]);
      setWarehouseLoadFailed(true);
    });
    return () => { live = false; };
  }, [warehouseRetry]);

  const go = async () => {
    const [providerCode, serviceCode] = courier.split(':');
    if (mode === 'one' && !providerCode) return showToast('Choose the courier to use.', 'error');
    if (!warehouse) return showToast('Choose an active pickup warehouse for the selected orders.', 'error');
    setBusy(true);
    try {
      if (selectedWarehouseIds.size !== 1 || !selectedWarehouseIds.has(warehouse.id)) {
        await apiFetch('/v1/orders/warehouse/bulk', { method: 'PATCH', body: { orderIds, warehouseId: warehouse.id } });
      }
      await assignCouriers(orderIds, showToast, async () => onDone(), mode === 'one' ? { providerCode, serviceCode } : undefined);
    }
    catch (e) { showToast(e instanceof ApiError ? e.message : 'The orders could not be queued. Please try again.', 'error'); }
    finally { setBusy(false); }
  };
  const row = (id, label, hint) => (
    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '11px 12px', borderRadius: 10, cursor: 'pointer', border: `1px solid ${mode === id ? T.NAVY : T.BORDER}`, background: mode === id ? 'rgba(56,119,252,.09)' : T.SURFACE }}>
      <input type="radio" disabled={busy} name="assign-mode" checked={mode === id} onChange={() => setMode(id)} style={{ marginTop: 3 }} />
      <span><b style={{ display: 'block', fontSize: 13.5, color: T.TEXT }}>{label}</b><small style={{ color: T.TEXT_MUTED, lineHeight: 1.5 }}>{hint}</small></span>
    </label>
  );
  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
        <div><b style={{ fontSize: 16, color: T.TEXT }}>Assign a courier to {orders.length} order{orders.length === 1 ? '' : 's'}</b><div style={{ fontSize: 12.5, color: T.TEXT_MUTED, marginTop: 3 }}>Choose how couriers are picked. Orders the courier cannot take stay in Ready to ship with the reason.</div></div>
        <Btn small disabled={busy} onClick={onClose}>Close</Btn>
      </div>
      {warehouseLoadFailed && <div role="alert" style={{ marginTop: 16, color: T.RED, fontSize: 12.5 }}>Could not load pickup warehouses. <Btn small onClick={() => { setWarehouses(null); setWarehouseLoadFailed(false); setWarehouseRetry((n) => n + 1); }}>Retry</Btn></div>}
      {warehouses === null && <div role="status" style={{ marginTop: 16, color: T.TEXT_MUTED, fontSize: 12.5 }}>Loading pickup warehouses…</div>}
      {warehouses?.length === 0 && !warehouseLoadFailed && <div style={{ marginTop: 16, color: T.TEXT_SECONDARY, fontSize: 12.5 }}>Add an active pickup warehouse before assigning these orders. <Btn small onClick={() => nav('warehouse')}>Add a warehouse</Btn></div>}
      {warehouses?.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <label style={{ display: 'grid', gap: 6, color: T.TEXT_SECONDARY, fontSize: 12.5, fontWeight: 700 }}>
            Pickup warehouse for selected orders
            <select aria-label="Pickup warehouse for selected orders" value={warehouseId} disabled={busy} onChange={(e) => (e.target.value === '__add' ? nav('warehouse') : setWarehouseId(e.target.value))} style={{ height: 38, width: '100%', border: `1px solid ${T.INPUT_BORDER}`, borderRadius: 8, background: T.SURFACE, color: T.TEXT, padding: '0 10px', fontSize: 13 }}>
              <option value="" disabled>Select a pickup warehouse</option>
              {warehouses.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              <option value="__add">+ Add a warehouse</option>
            </select>
          </label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginTop: 8, color: T.TEXT_SECONDARY, fontSize: 12.5 }}>
            <Btn small disabled={busy} onClick={() => nav('warehouse')}>+ Add a warehouse</Btn>
            <span>{warehouse ? <>{warehouse.address_line_1}, {warehouse.city} · <b style={{ color: T.TEXT }}>{warehouse.pincode}</b></> : <span style={{ color: T.AMBER }}>Select a pickup warehouse before assigning.</span>}</span>
          </div>
          <small style={{ display: 'block', marginTop: 6, color: T.TEXT_MUTED, fontSize: 11.5 }}>The selected warehouse is saved for all selected unbooked orders before courier assignment.</small>
        </div>
      )}
      {(() => {
        const big = orders.filter((o) => boxLooksWrong(o.total_weight_g, o.volumetric_weight_g ?? volumetricG(o.package_length_mm, o.package_width_mm, o.package_height_mm))).length;
        return big ? <div role="note" style={{ marginTop: 18, padding: '14px 16px', borderRadius: 12, background: '#FFF7E0', border: '1px solid #E0B24A', color: '#6B4A00', fontSize: 13, lineHeight: 1.5 }}>{big} of these order{big === 1 ? ' is' : 's are'} billed by a box more than 3 times heavier than the parcel, so the courier charge is for the box. Close this and check those orders (Track shows &quot;Check box size&quot;) if the size is wrong.</div> : null;
      })()}
      <div style={{ display: 'grid', gap: 12, marginTop: 20 }}>
        {row('auto', 'Automatic: use my courier priority', 'Each order follows your courier rules (Settings > Courier rules). If a courier cannot ship it, the next one is tried.')}
        {row('one', 'One courier for all selected orders', 'You pick the courier. Nothing else is tried for these orders.')}
      </div>
      {mode === 'auto' && <button disabled={busy} type="button" onClick={() => nav('courier-rules')} style={{ marginTop: 8, border: 0, background: 'transparent', color: T.ACCENT, fontSize: 12.5, cursor: 'pointer', padding: 0 }}>Review my courier rules</button>}
      {mode === 'one' && (
        <div style={{ marginTop: 12 }}>
          {options === false && <div role="alert">Could not load couriers. <Btn small onClick={() => { setOptions(null); setRetry((n) => n + 1); }}>Retry</Btn></div>}
          <select disabled={busy} aria-label="Courier" value={courier} onChange={(e) => setCourier(e.target.value)} style={{ height: 38, width: '100%', border: `1px solid ${T.INPUT_BORDER}`, borderRadius: 8, background: T.SURFACE, color: T.TEXT, padding: '0 10px', fontSize: 13 }}>
            <option value="">{options === false ? 'Couriers unavailable' : options === null ? 'Loading your couriers…' : options.length ? 'Select a courier' : 'No courier is enabled for your account'}</option>
            {(options || []).map((o) => <option key={`${o.code}:${o.service_code}`} value={`${o.code}:${o.service_code}`}>{o.name} · {o.display_name}</option>)}
          </select>
        </div>
      )}
      <div style={{ display: 'flex', gap: 12, marginTop: 24 }}>
        <Btn primary loading={busy} disabled={!warehouse || warehouseLoadFailed || warehouses === null || (mode === 'one' && !courier)} onClick={go}>{busy ? 'Assigning…' : `Assign ${orders.length} order${orders.length === 1 ? '' : 's'}`}</Btn>
        <Btn disabled={busy} onClick={onClose}>Cancel</Btn>
      </div>
    </>
  );
}

// `orders` = the not-yet-shipped rows from Track. One order opens the live rate chooser, several open the assignment options.
export default function CourierChooser({ orders, onClose, onDone, onEdit }) {
  const [busy, setBusy] = useState(false);
  if (!orders?.length) return null;
  return <Overlay onClose={busy ? undefined : onClose}>{orders.length === 1 ? <SingleOrder order={orders[0]} onClose={onClose} onDone={onDone} onEdit={onEdit} busy={busy} setBusy={setBusy} /> : <ManyOrders orders={orders} onClose={onClose} onDone={onDone} busy={busy} setBusy={setBusy} />}</Overlay>;
}
