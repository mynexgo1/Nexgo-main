'use client';
import BoxWeightNote from './BoxWeightNote';
import { FIX_IN_FORM, volumetricG } from '@/lib/boxWeight';
import { useState } from 'react';
import { apiFetch, ApiError } from '@/lib/api';
import * as T from '@/lib/theme';
import { toPatch } from '@/lib/failedOrders';
import { given } from '../backend/src/shared/orderValues.ts';
import { Btn } from './Kit';

const FIELD = { height: 38, boxSizing: 'border-box', width: '100%', border: `1px solid ${T.INPUT_BORDER}`, borderRadius: 8, background: T.SURFACE, color: T.TEXT, padding: '0 10px', fontSize: 13, outline: 'none' };
const LABEL = { display: 'block', fontSize: 12, fontWeight: 650, color: T.TEXT_LABEL };

// Edit an order that has no courier yet (Track > Ready to ship). Saves through PATCH /v1/orders/:id/details, the same call as the corrected-file upload,
// so the server refuses it once a shipment exists or a booking is in progress.
export default function OrderEditDialog({ order, onClose, onSaved }) {
  const o = order;
  const [v, setV] = useState({
    customerName: o.customer_name || '', phone: o.customer_phone || '', address1: given('addressLine1', o.customer_address1), address2: o.customer_address2 || '', landmark: o.customer_landmark || '',
    city: given('city', o.customer_city), state: given('state', o.customer_state), pincode: given('pincode', o.customer_pincode),
    weightG: o.total_weight_g || '', length: o.package_length_mm ? o.package_length_mm / 10 : '', width: o.package_width_mm ? o.package_width_mm / 10 : '', height: o.package_height_mm ? o.package_height_mm / 10 : '',
    paymentMode: o.payment_mode === 'cod' ? 'cod' : 'prepaid', codAmount: o.payment_mode === 'cod' ? Number(o.cod_amount_paise || 0) / 100 : '',
    ewayBill: o.eway_bill_number || '',
  });
  const [busy, setBusy] = useState(false); const [errors, setErrors] = useState([]);
  const set = (k) => (e) => setV((s) => ({ ...s, [k]: e.target.value }));
  const text = (label, k, extra = {}) => <label style={LABEL}>{label}<input style={{ ...FIELD, marginTop: 5 }} value={v[k]} onChange={set(k)} {...extra} /></label>;

  const save = async (e) => {
    e.preventDefault(); if (busy) return;
    const { errors: bad, body } = toPatch(v);
    if (bad.length) return setErrors(bad);
    setBusy(true); setErrors([]);
    try { await apiFetch(`/v1/orders/${o.id}/details`, { method: 'PATCH', body }); onSaved(); }
    catch (x) { setErrors([x instanceof ApiError ? x.message : 'Could not save the order.']); setBusy(false); }
  };

  return (
    <div role="dialog" aria-modal="true" aria-label="Edit order" style={{ position: 'fixed', inset: 0, zIndex: 140, background: 'rgba(11,31,68,.5)', display: 'grid', placeItems: 'center', padding: 16, overflowY: 'auto' }}>
      <form onSubmit={save} style={{ background: 'var(--nx-surface)', border: '1px solid var(--nx-border)', borderRadius: 16, width: 'min(680px, 100%)', padding: '28px 30px', maxHeight: '92vh', overflowY: 'auto' }}>
        <b style={{ fontSize: 16, color: T.TEXT }}>Edit order {o.order_number}</b>
        <div style={{ fontSize: 12.5, color: T.TEXT_MUTED, marginTop: 3 }}>NEXGO ID {o.nexgo_order_id}. You can change the delivery address, the parcel and the payment until a courier is assigned.</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '16px 18px', marginTop: 22 }}>
          {text('Customer name', 'customerName')}{text('Mobile', 'phone', { inputMode: 'numeric' })}
          {text('Address line 1', 'address1')}{text('Address line 2', 'address2')}
          {text('Landmark', 'landmark')}{text('City', 'city')}
          {text('State', 'state')}{text('Pincode', 'pincode', { inputMode: 'numeric', maxLength: 6 })}
          {text('Weight (g)', 'weightG', { inputMode: 'decimal' })}{text('Length (cm)', 'length', { inputMode: 'decimal' })}
          {text('Breadth (cm)', 'width', { inputMode: 'decimal' })}{text('Height (cm)', 'height', { inputMode: 'decimal' })}
          <label style={LABEL}>Payment mode<select style={{ ...FIELD, marginTop: 5 }} value={v.paymentMode} onChange={set('paymentMode')}><option value="prepaid">Prepaid</option><option value="cod">COD</option></select></label>
          {v.paymentMode === 'cod' && text('COD amount (₹)', 'codAmount', { inputMode: 'decimal' })}
          {text('E-way bill no. (₹50,000+ parcels)', 'ewayBill', { inputMode: 'numeric', maxLength: 12, placeholder: '12 digits' })}
        </div>
        {(() => { const mm = [v.length, v.width, v.height].map((x) => Number(x) * 10); const g = Number(v.weightG); const vol = volumetricG(...mm); return g > 0 ? <BoxWeightNote deadG={g} billedG={Math.max(g, vol)} lengthMm={mm[0]} widthMm={mm[1]} heightMm={mm[2]} fix={FIX_IN_FORM} /> : null; })()}
        {errors.length > 0 && <ul style={{ margin: '14px 0 0', paddingLeft: 18, color: T.RED, fontSize: 12.5 }}>{errors.map((m) => <li key={m}>{m}</li>)}</ul>}
        <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end', marginTop: 26 }}>
          <Btn type="button" onClick={onClose}>Cancel</Btn>
          <Btn primary type="submit" loading={busy}>Save changes</Btn>
        </div>
      </form>
    </div>
  );
}
