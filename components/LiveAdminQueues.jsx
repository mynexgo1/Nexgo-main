'use client';
import FitTable from './FitTable';
/* eslint-disable react/jsx-key -- cell arrays are positional; each cell is keyed by its <td> when rendered */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { useRouter } from 'next/navigation';
import { adminApi, ApiError } from '@/lib/api';
import { useAppState } from '@/lib/AppStateContext';
import * as T from '@/lib/theme';
import { usePagedNav } from '@/lib/usePageNav';
import { saveRows } from '@/lib/exportFile';
import { askText } from '@/lib/dialog';
import { Pagination, Peek, ProductCell } from './Kit';

const CARD = { background: 'var(--ops-surface)', border: '1px solid var(--ops-border)', borderRadius: 10, boxShadow: 'var(--ops-shadow)' };
const FIELD = { height: 33, padding: '0 10px', border: '1px solid var(--ops-border)', borderRadius: 8, background: 'var(--ops-surface)', color: 'var(--ops-text)', fontSize: 12.5 };
const title = (value = '') => value.replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const INR_FORMATTER = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = (paise = 0) => INR_FORMATTER.format(Number(paise) / 100);

function Badge({ children, tone = 'neutral' }) { const map = tone === 'ok' ? ['#137D50', '#E8F7EF'] : tone === 'warn' ? ['#9B6500', '#FFF5DF'] : tone === 'bad' ? ['#B23A2B', '#FFF0EE'] : ['var(--ops-muted)', 'var(--ops-surface-soft)']; return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 8px', borderRadius: 99, color: map[0], background: map[1], fontSize: 11.5, fontWeight: 750, whiteSpace: 'nowrap' }}><span style={{ width: 5, height: 5, borderRadius: 9, background: map[0] }} />{children}</span>; }
function Button({ children, onClick, disabled, primary = false }) { return <motion.button whileTap={disabled ? undefined : { scale: .97 }} disabled={disabled} onClick={onClick} style={{ minHeight: 31, padding: '0 10px', border: `1px solid ${primary ? T.NAVY : 'var(--ops-border)'}`, borderRadius: 8, background: primary ? T.NAVY : 'var(--ops-surface)', color: primary ? '#fff' : 'var(--ops-heading)', fontSize: 12, fontWeight: 720, cursor: disabled ? 'wait' : 'pointer', opacity: disabled ? .55 : 1 }}>{children}</motion.button>; }

const day = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '');
const stamp = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');
// The NDR reason the operator needs: the courier's own words when we have them, else our reason code.
const ndrReasonOf = (r) => r.ndr_reason || (r.ndr_reason_code ? title(r.ndr_reason_code) : '') || (r.state === 'ndr' ? r.courier_status_note || '' : '');
const SHIPMENT_STATES = ['booked', 'pickup_pending', 'pickup_scheduled', 'in_transit', 'out_for_delivery', 'ndr', 'delivered', 'rto_in_transit', 'rto', 'lost', 'cancelled'];
const SHIPMENT_EXPORT_HEAD = ['AWB', 'Order number', 'NEXGO order ID', 'Seller', 'Seller ID (NEXGO code)', 'Courier', 'Service', 'Aggregator', 'Payment', 'COD amount (Rs)', 'Charge (Rs)', 'Weight (kg)', 'Booked on', 'Pickup date', 'Pickup warehouse', 'Pickup pincode', 'Customer', 'Customer phone', 'Customer address', 'City', 'State', 'Delivery pincode', 'Product names', 'SKU', 'Quantity of each', 'Number of products', 'Total quantity', 'Attempts', 'NDR reason', 'Courier status', 'Status', 'Delivered on'];
// Several products in one order: names, SKUs and quantities are listed in the same order, so the first SKU belongs to the first name.
const eachItem = (r, key) => { const list = r.item_list || []; return list.length === 1 ? list[0][key] : list.map((i) => i[key]).join('; '); };
const shipmentExportRow = (r) => [r.awb, r.order_number, r.nexgo_order_id, r.seller_name, r.seller_code, r.courier_name, r.service_name, r.aggregator ? title(r.aggregator) : '', r.payment_mode === 'cod' ? 'COD' : 'Prepaid', r.payment_mode === 'cod' ? Number(r.cod_amount_paise || 0) / 100 : '', Number(r.shipping_charge_paise || 0) / 100, r.chargeable_weight_g ? Number(r.chargeable_weight_g) / 1000 : '', stamp(r.booked_at), stamp(r.picked_up_at), r.warehouse_name, r.pickup_pincode, r.customer_name, r.customer_phone, r.customer_address, r.customer_city, r.customer_state, r.delivery_pincode, eachItem(r, 'name'), eachItem(r, 'sku'), eachItem(r, 'quantity'), r.products ?? 0, r.quantity ?? 0, r.attempts ?? 0, ndrReasonOf(r), r.courier_status_note || r.courier_status || '', title(r.state), stamp(r.delivered_at)];
const EXPORT_CAP = 50_000;
const addressOf = (r) => [r.customer_address, r.customer_city, r.customer_state, r.delivery_pincode].filter(Boolean).join(', ');

const slug = (v = '') => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Admin "Add courier": a courier (Delhivery, Bluedart ...) is added by hand and books through an aggregator (Lorrigo, Shiprocket ... whichever are set up on Integrations).
// The aggregator is never listed as a courier itself; each service just stores the aggregator's own id for it.
function AddCourier({ onAdded }) {
  const { showToast } = useAppState();
  const blank = { name: '', cod: true, aggregator: '', services: [{ name: '', type: 'surface', externalId: '' }] };
  const [open, setOpen] = useState(false); const [f, setF] = useState(blank); const [catalogue, setCatalogue] = useState(null); const [busy, setBusy] = useState(false);
  const [aggregators, setAggregators] = useState(null); // the aggregators that are set up on Integrations (id, label)
  useEffect(() => {
    if (!open || aggregators !== null) return;
    adminApi.aggregators().then((x) => { const list = (x.items || []).filter((a) => a.configured); setAggregators(list); setF((s) => (s.aggregator ? s : { ...s, aggregator: list[0]?.id || '' })); }).catch(() => setAggregators([]));
  }, [open, aggregators]);
  const aggLabel = (aggregators || []).find((a) => a.id === f.aggregator)?.label || 'the aggregator';
  // The services on offer belong to the chosen aggregator: read them again when it changes.
  useEffect(() => {
    if (!open || !f.aggregator) return undefined;
    let live = true; setCatalogue(null); // eslint-disable-line react-hooks/set-state-in-effect -- the list belongs to the aggregator picked above
    adminApi.aggregatorCouriers(f.aggregator).then((x) => { if (live) setCatalogue(x.items || []); }).catch(() => { if (live) setCatalogue([]); });
    return () => { live = false; };
  }, [open, f.aggregator]);
  const setService = (i, patch) => setF((s) => ({ ...s, services: s.services.map((x, j) => (j === i ? { ...x, ...patch } : x)) }));
  const save = async () => {
    const code = slug(f.name);
    if (f.name.trim().length < 2 || code.length < 2) { showToast('Enter the courier name.', 'error'); return; }
    if (f.services.some((s) => s.name.trim().length < 2 || !s.externalId.trim())) { showToast('Each service needs a name and its aggregator service.', 'error'); return; }
    setBusy(true);
    try {
      await adminApi.createCourier({ code, name: f.name.trim(), integrationState: 'live', supportsCod: f.cod, aggregator: f.aggregator,
        services: f.services.map((s) => ({ code: slug(s.name), displayName: s.name.trim(), serviceType: s.type, externalServiceId: s.externalId.trim() })) });
      showToast(`${f.name.trim()} added`); setF(blank); setOpen(false); onAdded();
    } catch (e) { showToast(e instanceof ApiError ? e.message : 'Could not add the courier', 'error'); } finally { setBusy(false); }
  };
  if (!open) return <div style={{ marginBottom: 14 }}><Button primary onClick={() => setOpen(true)}>+ Add courier</Button></div>;
  return (
    <section style={{ ...CARD, padding: 16, marginBottom: 14 }}>
      <div style={{ fontSize: 14, fontWeight: 760, color: 'var(--ops-heading)' }}>Add courier</div>
      <p style={{ margin: '5px 0 12px', fontSize: 12.5, color: 'var(--ops-muted)' }}>Add the courier sellers will see, for example Delhivery. Bookings go through the aggregator; the aggregator itself is never shown to sellers as a courier.</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))', gap: 10 }}>
        <input aria-label="Courier name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Courier name (e.g. Delhivery)" maxLength={120} style={FIELD} />
        <select aria-label="Books through" value={f.aggregator} onChange={(e) => setF({ ...f, aggregator: e.target.value, services: f.services.map((x) => ({ ...x, externalId: '' })) })} style={FIELD}>
          {aggregators === null && <option value="">Loading…</option>}
          {aggregators?.length === 0 && <option value="">No aggregator set up (see Integrations)</option>}
          {(aggregators || []).map((a) => <option key={a.id} value={a.id}>Books through {a.label}</option>)}
        </select>
        <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5 }}><input type="checkbox" checked={f.cod} onChange={(e) => setF({ ...f, cod: e.target.checked })} /> Supports COD</label>
      </div>
      <div style={{ marginTop: 12, fontSize: 11.5, fontWeight: 750, letterSpacing: '.07em', textTransform: 'uppercase', color: 'var(--ops-muted)' }}>Services</div>
      {f.services.map((s, i) => (
        <div key={i} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 8, marginTop: 8 }}>
          <input aria-label="Service name" value={s.name} onChange={(e) => setService(i, { name: e.target.value })} placeholder="Service name (e.g. Delhivery Surface 0.5 kg)" maxLength={120} style={FIELD} />
          <select aria-label="Service type" value={s.type} onChange={(e) => setService(i, { type: e.target.value })} style={FIELD}>{['surface', 'express', 'air'].map((t) => <option key={t} value={t}>{title(t)}</option>)}</select>
          {f.aggregator && (catalogue?.length
            ? <select aria-label="Aggregator service" value={s.externalId} onChange={(e) => { const c = catalogue.find((x) => x.id === e.target.value); setService(i, { externalId: e.target.value, ...(c && !s.name.trim() ? { name: c.name } : {}), ...(c && ['surface', 'express', 'air'].includes(c.type) ? { type: c.type } : {}) }); }} style={FIELD}><option value="">Pick the {aggLabel} service</option>{catalogue.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
            : <input aria-label="Aggregator service id" value={s.externalId} onChange={(e) => setService(i, { externalId: e.target.value })} placeholder={catalogue === null ? `Loading ${aggLabel} services…` : `${aggLabel} service id`} style={FIELD} />)}
        </div>
      ))}
      <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
        <Button onClick={() => setF({ ...f, services: [...f.services, { name: '', type: 'surface', externalId: '' }] })}>+ Add service</Button>
        <Button primary disabled={busy} onClick={save}>Save courier</Button><Button onClick={() => { setOpen(false); setF(blank); }}>Cancel</Button>
      </div>
    </section>
  );
}

// Admin "Manage pincode": a pincode blocked here is blocked for every seller; opening it opens it for all sellers.
function ManagePincode() {
  const { showToast } = useAppState();
  const [text, setText] = useState(''); const [note, setNote] = useState(''); const [blocked, setBlocked] = useState(null); const [busy, setBusy] = useState(false);
  const load = useCallback(() => adminApi.pincodeBlocks().then((x) => setBlocked(x.items || [])).catch(() => setBlocked([])), []);
  useEffect(() => { load(); }, [load]);
  const parse = () => {
    const tokens = text.split(/[\s,;]+/).filter(Boolean);
    const bad = tokens.filter((t) => !/^\d{6}$/.test(t));
    if (!tokens.length) { showToast('Enter one or more 6-digit pincodes.', 'error'); return null; }
    if (bad.length) { showToast(`Not a valid pincode: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? '…' : ''}`, 'error'); return null; }
    if (tokens.length > 5000) { showToast('At most 5,000 pincodes at a time.', 'error'); return null; }
    return [...new Set(tokens)];
  };
  const act = async (mode) => {
    const pins = parse(); if (!pins) return;
    setBusy(true);
    try {
      if (mode === 'block') { const r = await adminApi.blockPincodes(pins, note.trim() || undefined); showToast(`${r.added} pincode(s) blocked for all sellers${r.added < r.requested ? ` (${r.requested - r.added} already blocked)` : ''}`); }
      else { const r = await adminApi.openPincodes(pins); showToast(`${r.removed} pincode(s) opened for all sellers${r.removed < r.requested ? ` (${r.requested - r.removed} were not blocked)` : ''}`); }
      setText(''); await load();
    } catch (e) { showToast(e instanceof ApiError ? e.message : 'Could not update pincodes', 'error'); } finally { setBusy(false); }
  };
  const openOne = async (pin) => { setBusy(true); try { await adminApi.openPincodes([pin]); showToast(`${pin} is open for all sellers`); await load(); } catch (e) { showToast(e instanceof ApiError ? e.message : 'Could not open pincode', 'error'); } finally { setBusy(false); } };
  return (
    <section style={{ ...CARD, padding: 16, marginBottom: 14 }}>
      <div style={{ fontSize: 14, fontWeight: 760, color: 'var(--ops-heading)' }}>Manage pincode</div>
      <p style={{ margin: '5px 0 12px', fontSize: 12.5, color: 'var(--ops-muted)' }}>Blocked pincodes are blocked for all sellers and every courier. Opening a pincode opens it for all sellers again.</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(220px,2fr) minmax(160px,1fr)', gap: 10 }}>
        <textarea aria-label="Pincodes" value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste pincodes separated by comma, space or new line" rows={3} style={{ ...FIELD, height: 'auto', padding: 10, resize: 'vertical', fontFamily: T.MONO }} />
        <input aria-label="Reason" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reason (optional)" maxLength={200} style={{ ...FIELD, alignSelf: 'start' }} />
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}><Button primary disabled={busy} onClick={() => act('block')}>Block for all sellers</Button><Button disabled={busy} onClick={() => act('open')}>Open for all sellers</Button></div>
      <div style={{ marginTop: 14, fontSize: 11.5, fontWeight: 750, letterSpacing: '.07em', textTransform: 'uppercase', color: 'var(--ops-muted)' }}>Blocked now{blocked ? ` · ${blocked.length}` : ''}</div>
      <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 7 }}>
        {blocked === null ? <span style={{ fontSize: 12.5, color: 'var(--ops-muted)' }}>Loading…</span> : !blocked.length ? <span style={{ fontSize: 12.5, color: 'var(--ops-muted)' }}>No pincode is blocked platform-wide.</span> : blocked.slice(0, 300).map((b) => <span key={b.pincode} title={[b.city, b.state, b.note].filter(Boolean).join(' · ')} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '4px 6px 4px 9px', borderRadius: 99, background: 'var(--ops-surface-soft)', border: '1px solid var(--ops-border)', fontFamily: T.MONO, fontSize: 12 }}>{b.pincode}<button type="button" aria-label={`Open ${b.pincode}`} disabled={busy} onClick={() => openOne(b.pincode)} style={{ border: 0, background: 'transparent', cursor: 'pointer', color: 'var(--ops-muted)', fontSize: 14, lineHeight: 1, padding: 0 }}>×</button></span>)}
        {blocked && blocked.length > 300 && <span style={{ fontSize: 12, color: 'var(--ops-muted)' }}>and {blocked.length - 300} more</span>}
      </div>
    </section>
  );
}

const FILTERED = ['orders', 'shipments', 'rto', 'ndr', 'pickups'];

export default function LiveAdminQueues({ activeId, mobile }) {
  const { nav, showToast, trackFocus, setTrackFocus } = useAppState();
  const router = useRouter();
  const [courierItems, setCourierItems] = useState(null); const [courierError, setCourierError] = useState(null); const [busy, setBusy] = useState('');
  const kind = activeId.replace('a-', '');
  const filtered = FILTERED.includes(kind);
  const [sellers, setSellers] = useState([]); const [couriers, setCouriers] = useState([]);
  const [sellerId, setSellerId] = useState(''); const [providerId, setProviderId] = useState('');
  const [q, setQ] = useState(''); const [qLive, setQLive] = useState('');
  const [state, setState] = useState(''); const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  const [exportFmt, setExportFmt] = useState('xlsx'); const [exporting, setExporting] = useState('');

  // Filter lists (sellers + couriers) load once per filtered screen.
  useEffect(() => {
    if (!filtered && kind !== 'couriers') return undefined;
    let live = true;
    if (filtered) adminApi.sellerOptions().then((x) => { if (live) setSellers(x.items || []); }).catch(() => {});
    // Shipments / RTO filter by the couriers that actually carry parcels (the full list has 170+ services, many with the same name).
    const shipped = kind === 'shipments' || kind === 'rto';
    (shipped ? adminApi.shipmentCouriers(kind === 'rto' ? { state: 'rto' } : {}) : adminApi.couriers()).then((x) => { if (live) setCouriers(x.items || []); }).catch(() => {});
    return () => { live = false; };
  }, [filtered, kind]);

  // Reset filters when the screen changes; a search hand-off from the top bar pre-fills the box.
  useEffect(() => { setSellerId(''); setProviderId(''); setQ(''); setQLive(''); setState(''); setFrom(''); setTo(''); }, [kind]); // eslint-disable-line react-hooks/set-state-in-effect -- screen switch resets the filters
  useEffect(() => {
    if (!trackFocus || !['orders', 'shipments'].includes(kind)) return;
    setQ(trackFocus); setQLive(trackFocus); setTrackFocus(''); // eslint-disable-line react-hooks/set-state-in-effect -- one-shot hand-off from the top-bar search
  }, [trackFocus, kind, setTrackFocus]);
  useEffect(() => { const t = window.setTimeout(() => setQLive(q.trim()), 300); return () => window.clearTimeout(t); }, [q]);

  // One numbered page at a time. Couriers are a short fixed list and come whole.
  const query = useMemo(() => {
    const p = new URLSearchParams();
    if (sellerId && filtered) p.set('sellerId', sellerId);
    if (kind === 'rto') p.set('state', 'rto');
    if (kind === 'shipments' && state) p.set('state', state);
    if (kind === 'shipments' && from) p.set('from', from);
    if (kind === 'shipments' && to) p.set('to', to);
    if (providerId && (kind === 'shipments' || kind === 'rto')) p.set('providerId', providerId);
    if (qLive && ['orders', 'shipments', 'rto'].includes(kind)) p.set('q', qLive);
    if (qLive && kind === 'sellers') p.set('search', qLive);
    return p.toString();
  }, [kind, sellerId, providerId, qLive, filtered, state, from, to]);
  const path = { sellers: '/v1/admin/sellers', orders: '/v1/admin/orders', shipments: '/v1/admin/shipments', rto: '/v1/admin/shipments', ndr: '/v1/admin/ndr' }[kind];
  const list = usePagedNav({ path, query, name: `admin-${kind}`, defaultSize: 25, enabled: !!path });
  const loadCouriers = useCallback(async () => { if (kind !== 'couriers') return; setCourierError(null); try { setCourierItems((await adminApi.couriers()).items || []); } catch (e) { setCourierError(e); } }, [kind]);
  useEffect(() => { loadCouriers(); }, [loadCouriers]); // eslint-disable-line react-hooks/set-state-in-effect -- async fetch on mount; state is set after the await
  const load = kind === 'couriers' ? loadCouriers : list.reload;
  const items = kind === 'couriers' ? courierItems : list.started ? list.items : null;
  const error = kind === 'couriers' ? courierError : list.error;

  const rows = useMemo(() => {
    if (!items) return items;
    // One row per courier service: Courier / Service Provider / Integration / Mode Type.
    if (kind === 'couriers') return items.flatMap((c) => (c.services?.length ? c.services : [null]).map((s, i) => ({ id: `${c.id}-${s?.id || i}`, courier: c, service: s })));
    return items;
  }, [items, kind]);

  const courierNameCounts = useMemo(() => {
    const counts = new Map();
    for (const courier of couriers) counts.set(courier.name, (counts.get(courier.name) || 0) + 1);
    return counts;
  }, [couriers]);

  const columns = { sellers: ['Seller Name', 'Email ID', 'KYC Status', 'Nexgo Code', 'Created on', 'POC', 'Status', 'View Details'], orders: ['Order', 'Seller', 'Customer', 'Flow', 'Value', 'State'], shipments: ['AWB / Order', 'Seller', 'Courier', 'Pickup', 'Customer & address', 'Product Details', 'Attempts', 'NDR reason', 'Charge', 'Status'], rto: ['AWB', 'Courier', 'Seller', 'Order', 'Charge', 'Status'], pickups: ['AWB', 'Seller', 'Warehouse', 'Courier', 'Booked on', 'Pickup', 'Status'], ndr: ['AWB', 'Seller', 'Reason', 'State'], couriers: ['Courier', 'Service Provider', 'Integration', 'Mode Type', 'COD', 'Courier ID'] }[kind];
  const cells = (r) => {
    if (kind === 'sellers') return [<b>{r.legal_name}</b>, r.email || '—', <Badge tone={r.kyc_status === 'verified' ? 'ok' : 'warn'}>{title(r.kyc_status)}</Badge>, <b style={{ fontFamily: T.MONO }}>{r.nexgo_code}</b>, new Date(r.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }), r.poc_name || '—', <Badge tone={r.state === 'active' ? 'ok' : r.state === 'suspended' ? 'bad' : 'warn'}>{title(r.state)}</Badge>, <Button onClick={() => router.push(`/admin/sellers/${r.id}`)}>View Details</Button>];
    if (kind === 'orders') { const flow = r.notes === 'Created from bulk order upload' ? 'bulk import' : r.order_flow; return [<b style={{ fontFamily: T.MONO }}>{r.order_number}</b>, r.seller_name, <><b>{r.customer_name}</b><small>{r.customer_city} · {r.customer_pincode}</small></>, <Badge tone={r.order_flow === 'reverse' ? 'warn' : r.order_flow === 'ship_now' ? 'ok' : 'neutral'}>{title(flow)}</Badge>, money(r.subtotal_paise), <Badge tone={r.state === 'booked' ? 'ok' : r.state === 'cancelled' ? 'bad' : 'neutral'}>{title(r.state)}</Badge>]; }
    if (kind === 'shipments') { const reason = ndrReasonOf(r); const sub = { display: 'block', color: 'var(--ops-muted)', fontSize: 11.5 }; return [
      <><b style={{ fontFamily: T.MONO }}>{r.awb}</b><small style={sub}>{r.order_number} · Booked {day(r.booked_at)}</small></>,
      <><b>{r.seller_name}</b><small style={{ ...sub, fontFamily: T.MONO }}>{r.seller_code || '—'}</small></>,
      <><b>{r.courier_name}</b><small style={sub}>{r.service_name}{r.aggregator ? ` · via ${title(r.aggregator)}` : ''}</small></>,
      <><b>{r.picked_up_at ? day(r.picked_up_at) : 'Not picked up'}</b><small style={sub}>{r.warehouse_name || '—'} · {r.pickup_pincode || '—'}</small></>,
      <>
        <div style={{ display: 'flex', flexWrap: 'nowrap', alignItems: 'center' }}><b>{r.customer_name}</b><Peek label={`Address of ${r.customer_name}: ${addressOf(r)}`} title={`${r.customer_name}${r.customer_phone ? ` · ${r.customer_phone}` : ''}`} text={addressOf(r)} color={T.ACCENT} /></div>
        <small style={sub}>{[r.customer_city, r.delivery_pincode].filter(Boolean).join(' · ')}</small>
      </>,
      <ProductCell r={{ ...r, sku: r.skus }} />,
      <b>{r.attempts || 0}</b>,
      reason ? <span style={{ display: 'block', maxWidth: 200, fontSize: 12.5 }}>{reason}</span> : <span style={{ color: 'var(--ops-muted)' }}>—</span>,
      <>{money(r.shipping_charge_paise)}<small style={sub}>{r.payment_mode === 'cod' ? `COD ${money(r.cod_amount_paise)}` : 'Prepaid'}</small></>,
      <Badge tone={r.state === 'delivered' ? 'ok' : r.state === 'ndr' || r.state === 'rto' || r.state === 'rto_in_transit' ? 'warn' : r.state === 'lost' || r.state === 'cancelled' ? 'bad' : 'neutral'}>{title(r.state)}</Badge>,
    ]; }
    if (kind === 'rto') return [<b style={{ fontFamily: T.MONO }}>{r.awb}</b>, <><b>{r.courier_name}</b><small>{r.service_name}</small></>, r.seller_name, r.order_number, money(r.shipping_charge_paise), <Badge tone={r.state === 'delivered' ? 'ok' : r.state === 'ndr' || r.state === 'rto' ? 'warn' : 'neutral'}>{title(r.state)}</Badge>];
    if (kind === 'pickups') return [<><b style={{ fontFamily: T.MONO }}>{r.awb}</b><small>{r.order_number}</small></>, r.seller_name, <b>{r.warehouse_name || '—'}</b>, r.courier_name, new Date(r.booked_at).toLocaleDateString('en-IN'), r.pickup_scheduled_at ? new Date(r.pickup_scheduled_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Not scheduled', <Badge tone={r.overdue ? 'bad' : 'warn'}>{r.overdue ? 'Missed' : 'Pickup pending'}</Badge>];
    if (kind === 'ndr') return [<b style={{ fontFamily: T.MONO }}>{r.awb}</b>, r.seller_name, <><b>{title(r.reason_code || 'Exception')}</b><small>{r.order_number}</small></>, <Badge tone={r.state === 'open' ? 'warn' : 'ok'}>{title(r.state)}</Badge>];
    const { courier: c, service: s } = r;
    return [<><b>{c.name}</b><small>{c.code}</small></>, c.aggregator ? title(c.aggregator) : s?.serviceProvider || 'Direct (3PL)', <Badge tone={c.integration_state === 'live' ? 'ok' : 'warn'}>{title(c.integration_state)}</Badge>, s ? title(s.type) : '—', c.supports_cod ? <Badge tone="ok">Enabled</Badge> : <Badge>Off</Badge>,
      !s || !c.aggregator ? <span style={{ color: 'var(--ops-muted)' }}>—</span>
        : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>{s.externalServiceId ? <b style={{ fontFamily: T.MONO }}>{s.externalServiceId}</b> : <Badge tone="bad">Missing: cannot book</Badge>}<Button disabled={busy === s.id} onClick={() => setServiceId(c, s)}>{s.externalServiceId ? 'Change' : 'Set ID'}</Button></span>];
  };
  // The aggregator's courier id for one service (Shiprocket courier_company_id ...). Without it the service is never offered or booked.
  const setServiceId = async (c, s) => {
    const value = await askText({ title: `Courier ID for ${s.name}`, message: `Enter the courier id ${title(c.aggregator)} uses for "${s.name}" (for Shiprocket: courier_company_id). Sellers with this courier on their rate card can book it as soon as you save.`, label: 'Courier ID', placeholder: 'e.g. 51', confirmLabel: 'Save ID' });
    if (value == null) return;
    setBusy(s.id);
    try { await adminApi.setCourierServiceId(s.id, value.trim()); showToast(`${s.name} now books with courier ID ${value.trim()}.`, 'success'); await loadCouriers(); }
    catch (e) { showToast(e instanceof ApiError ? e.message : 'Could not save the courier ID.', 'error'); } finally { setBusy(''); }
  };
  const empty = <div style={{ ...CARD, padding: 48, textAlign: 'center', color: 'var(--ops-muted)', fontSize: 13.5 }}>{error instanceof ApiError && error.status === 401 ? <><div>Sign in as a platform administrator to load this live queue.</div><div style={{ marginTop: 15 }}><Button onClick={() => nav('admin-login')}>Admin sign in</Button></div></> : error ? 'This list could not be loaded. Try Refresh.' : (qLive || sellerId || providerId || state || from || to) ? 'Nothing matches these filters.' : `No live ${kind} to show yet.`}</div>;
  const courierFilter = (kind === 'shipments' || kind === 'rto') && couriers.length > 0;
  // Same courier name on two aggregators (Amazon via Lorrigo / via Shiprocket) gets the aggregator added so the options can be told apart.
  const courierLabel = (c) => `${c.name}${courierNameCounts.get(c.name) > 1 && c.aggregator ? ` · ${title(c.aggregator)}` : ''}${c.shipments != null ? ` (${Number(c.shipments).toLocaleString('en-IN')})` : ''}`;
  const exportShipments = async () => {
    if (exporting) return;
    const base = Object.fromEntries(new URLSearchParams(query));
    const out = [SHIPMENT_EXPORT_HEAD]; let total = 0;
    try {
      for (let page = 1; out.length - 1 < EXPORT_CAP; page += 1) {
        setExporting(total ? `${(out.length - 1).toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')}` : 'Starting');
        const res = await adminApi.shipments({ ...base, page, pageSize: 1000 });
        total = Number(res.total ?? 0);
        (res.items || []).forEach((r) => out.push(shipmentExportRow(r)));
        if (!res.items?.length || !res.hasMore) break;
      }
      if (out.length === 1) { showToast('Nothing to export for these filters.', 'error'); return; }
      await saveRows(out, `nexgo-${kind}-${new Date().toISOString().slice(0, 10)}`, exportFmt, kind === 'rto' ? 'RTO' : 'Shipments');
      showToast(total > out.length - 1 ? `Exported the newest ${(out.length - 1).toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} shipments. Narrow the filters for the rest.` : `Exported ${(out.length - 1).toLocaleString('en-IN')} shipments.`, 'success');
    } catch (e) { showToast(e instanceof ApiError ? e.message : 'Export failed. Try again.', 'error'); } finally { setExporting(''); }
  };
  return <div style={{ padding: mobile ? '14px 12px 42px' : '18px 28px 48px', maxWidth: '100%', margin: '0 auto' }}>
    {kind === 'couriers' && <><AddCourier onAdded={load} /><ManagePincode /></>}
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 13, flexWrap: 'wrap' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {['orders', 'shipments', 'rto', 'sellers'].includes(kind) && <input aria-label="Search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={kind === 'orders' ? 'Search order, customer or phone' : kind === 'sellers' ? 'Search seller name, email or Nexgo code' : kind === 'shipments' ? 'Search AWB, order, customer or pincode' : 'Search AWB or order number'} style={{ ...FIELD, width: mobile ? '100%' : 260 }} />}
        {courierFilter && <select aria-label="Courier" value={providerId} onChange={(e) => setProviderId(e.target.value)} style={{ ...FIELD, maxWidth: 240 }}><option value="">All couriers</option>{couriers.map((c) => <option key={c.id} value={c.id}>{courierLabel(c)}</option>)}</select>}
        {kind === 'shipments' && <select aria-label="Status" value={state} onChange={(e) => setState(e.target.value)} style={{ ...FIELD, maxWidth: 180 }}><option value="">All statuses</option>{SHIPMENT_STATES.map((x) => <option key={x} value={x}>{title(x)}</option>)}</select>}
        {kind === 'shipments' && <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--ops-muted)' }}>Booked<input aria-label="Booked from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} style={FIELD} />to<input aria-label="Booked to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} style={FIELD} /></label>}
        {filtered && <select aria-label="Seller" value={sellerId} onChange={(e) => setSellerId(e.target.value)} style={{ ...FIELD, maxWidth: 220 }}><option value="">All sellers</option>{sellers.map((s) => <option key={s.id} value={s.id}>{s.legal_name}</option>)}</select>}
        <span style={{ color: 'var(--ops-muted)', fontSize: 13 }}>{rows ? `${Number(kind === 'couriers' ? rows.length : list.total ?? 0).toLocaleString('en-IN')} record${(kind === 'couriers' ? rows.length : list.total) === 1 ? '' : 's'}` : 'Connecting to platform operations'}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {(kind === 'shipments' || kind === 'rto') && <><select aria-label="Export format" value={exportFmt} onChange={(e) => setExportFmt(e.target.value)} style={FIELD}><option value="xlsx">Excel</option><option value="csv">CSV</option></select><Button primary disabled={!!exporting || !list.total} onClick={exportShipments}>{exporting ? `Exporting… ${exporting}` : 'Export'}</Button></>}
        <Button onClick={load}>Refresh</Button>
      </div>
    </div>
    {!rows && !error ? <div style={{ ...CARD, minHeight: 220, display: 'grid', placeItems: 'center', color: 'var(--ops-muted)' }}>Loading live queue</div> : error || !rows?.length ? empty : <div style={{ ...CARD, overflow: 'hidden' }}><div style={{ overflowX: 'auto' }}><FitTable className={kind === 'shipments' ? 'nx-admin-shipments' : ''} style={{ width: '100%', minWidth: 680, borderCollapse: 'collapse' }}><thead><tr>{columns.map((x) => <th key={x} style={{ padding: '11px 15px', background: 'var(--ops-surface-soft)', textAlign: 'left', color: 'var(--ops-muted)', fontSize: 10.5, letterSpacing: '.075em', textTransform: 'uppercase' }}>{x}</th>)}</tr></thead><tbody>{rows.map((row) => <tr key={row.id}>{cells(row).map((cell, index) => <td key={index} style={{ padding: '13px 15px', borderTop: '1px solid var(--ops-divider)', color: 'var(--ops-text)', fontSize: 13, fontWeight: typeof cell === 'string' || typeof cell === 'number' ? 560 : 400 }}>{cell}</td>)}</tr>)}</tbody></FitTable></div>{kind !== 'couriers' && <Pagination page={list.page} pages={list.pages} size={list.size} total={list.total} loading={list.loading} onPage={list.setPage} onSize={list.setSize} noun="records" />}</div>}
  </div>;
}
