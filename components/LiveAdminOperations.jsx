'use client';
import FitTable from './FitTable';
/* eslint-disable react/jsx-key -- cell arrays are positional; each cell is keyed by its <td> when rendered */

import { askConfirm, askText } from '@/lib/dialog';
import { useCallback, useEffect, useState } from 'react';
import { adminApi, apiFetch, ApiError } from '@/lib/api';
import { useAppState } from '@/lib/AppStateContext';
import * as T from '@/lib/theme';
import { maskedIdProof } from '@/lib/idProof';
import { usePagedNav } from '@/lib/usePageNav';
import { INVOICE_CSS, MonthlyInvoiceSheet } from './documents/MonthlyInvoiceViewer';
import { Pagination, dayText, invoicePeriod, isoDay } from './Kit';

const CARD = { background: 'var(--nx-surface)', border: '1px solid var(--nx-border)', borderRadius: 10, boxShadow: '0 1px 2px rgba(20,44,66,.04), 0 8px 24px rgba(20,44,66,.045)' };
const title = (v = '') => v.replaceAll('_', ' ').replace(/\b\w/g, c => c.toUpperCase());
const money = (v = 0) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(v) / 100);
function Button({ children, onClick, disabled, primary = false }) { return <button onClick={onClick} disabled={disabled} style={{ height: 33, padding: '0 10px', borderRadius: 8, border: `1px solid ${primary ? T.NAVY : T.INPUT_BORDER}`, color: primary ? '#fff' : T.TEXT, background: primary ? T.NAVY : T.SURFACE, fontSize: 12, fontWeight: 720, cursor: disabled ? 'wait' : 'pointer', opacity: disabled ? .6 : 1 }}>{children}</button>; }
function Pill({ children, tone = 'ok' }) { const c = tone === 'warn' ? T.AMBER : tone === 'bad' ? T.RED : T.GREEN; return <span style={{ display: 'inline-flex', padding: '4px 8px', borderRadius: 99, color: c, background: `${c}14`, fontWeight: 720, fontSize: 11.5 }}>{children}</span>; }

// Placeholder until a real bank transfer reference is captured from the payout rail.

// The list behind each screen: one numbered page at a time, exact totals.
const LISTS = {
  'a-kyc': ['/v1/admin/kyc', 'status=pending_review'], 'a-wallets': ['/v1/admin/wallets', ''], 'a-cod': ['/v1/admin/cod-remittances', ''], 'a-invoices': ['/v1/admin/invoices', ''], 'a-jobs': ['/v1/admin/jobs', ''],
};

// Admin: how many days after delivery a seller's COD is paid (D+N).
function PayoutDays() {
  const { showToast } = useAppState();
  const [sellers, setSellers] = useState([]); const [id, setId] = useState(''); const [days, setDays] = useState(2);
  useEffect(() => { adminApi.sellerOptions().then((x) => setSellers(x.items || [])).catch(() => {}); }, []);
  const save = async () => { try { await apiFetch(`/v1/admin/sellers/${id}/remittance-days`, { method: 'PUT', body: { days: Number(days) } }); showToast(`Payout day set to D+${days}`); } catch (e) { showToast(e.message || 'Could not save payout days', 'error'); } };
  return <div style={{ ...CARD, padding: 14, marginBottom: 14, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}><b style={{ fontSize: 13, color: T.TEXT }}>COD payout day (D+N)</b><select aria-label="Seller" value={id} onChange={(e) => setId(e.target.value)} style={{ height: 33, borderRadius: 8, border: `1px solid ${T.INPUT_BORDER}`, padding: '0 8px', background: T.SURFACE, color: T.TEXT }}><option value="">Select seller</option>{sellers.map((x) => <option key={x.id} value={x.id}>{x.legal_name || x.name}</option>)}</select>D+<input aria-label="Days after delivery" type="number" min="0" max="15" value={days} onChange={(e) => setDays(e.target.value)} style={{ width: 64, height: 33, borderRadius: 8, border: `1px solid ${T.INPUT_BORDER}`, padding: '0 8px', background: T.SURFACE, color: T.TEXT }} /><Button primary disabled={!id} onClick={save}>Save</Button><span style={{ fontSize: 12, color: T.TEXT_MUTED }}>Delivered on 10 Oct with D+2 is paid on 12 Oct. Wallet debt is recovered from the payout first.</span></div>;
}

// Admin: cut a COD cycle for one seller from its delivered COD shipments in a date range (they show up as Pending, then Approve and Mark remitted).
// Monthly invoices are created by the worker on the 1st (India date); this runs the same thing by hand for any month.
function GenerateMonthlyInvoices({ onDone }) {
  const { showToast } = useAppState();
  const [month, setMonth] = useState(() => { const d = new Date(Date.now() + 330 * 60_000); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); });
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try { const r = await apiFetch('/v1/admin/invoices/generate-month', { method: 'POST', body: { month } }); showToast(r.failed?.length ? `${r.created} invoices created, ${r.failed.length} failed: ${r.failed[0].error}` : r.created ? `${r.created} invoice${r.created === 1 ? '' : 's'} created for ${month}` : `Nothing new for ${month}: every seller that shipped already has its invoice`, r.failed?.length ? 'error' : undefined); onDone(); }
    catch (e) { showToast(e.message || 'Could not create the invoices', 'error'); } finally { setBusy(false); }
  };
  return <div style={{ ...CARD, padding: 14, marginBottom: 14, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}><b style={{ fontSize: 13, color: T.TEXT }}>Monthly invoices</b><span style={{ fontSize: 12.5, color: T.TEXT_SECONDARY }}>Created automatically on the 1st for every seller that shipped and has no invoice for that month yet (cancelled parcels and orders not yet shipped are not billed).</span><input type="month" aria-label="Invoice month" value={month} onChange={(e) => setMonth(e.target.value)} style={{ height: 33, borderRadius: 8, border: `1px solid ${T.INPUT_BORDER}`, padding: '0 8px', background: T.SURFACE, color: T.TEXT }} /><Button onClick={run} disabled={busy || !month}>{busy ? 'Creating…' : 'Create invoices for this month'}</Button></div>;
}

// One client's invoice made by the admin. Nexgo fills in the shipments and freight for the dates; both can be typed over, and GST and the total follow.
// Dates already on an invoice are refused, and the monthly run skips a client who has an invoice in that month. With `editing` (a draft from the list) the same form changes that draft.
function ManualInvoice({ onDone, editing, onClose }) {
  const { showToast } = useAppState();
  const [sellers, setSellers] = useState([]); const [id, setId] = useState(editing?.seller_id || ''); const [busy, setBusy] = useState(false);
  const [from, setFrom] = useState(() => editing?.period_start || `${isoDay(-1).slice(0, 7)}-01`); const [to, setTo] = useState(() => editing?.period_end || isoDay(-1)); // this month up to yesterday
  // Typed over Nexgo's own numbers; null = not typed. New dates or another client start from Nexgo's numbers again.
  const [typed, setTyped] = useState(() => (editing ? { count: String(editing.shipment_count), freight: String(Number(editing.subtotal_paise) / 100) } : { count: null, freight: null }));
  const [found, setFound] = useState({ key: '', data: null, error: '' });
  const datesOk = !!from && !!to && to >= from; const key = id && datesOk ? `${id}|${from}|${to}` : '';
  useEffect(() => { if (!editing) adminApi.sellerOptions().then((x) => setSellers(x.items || [])).catch((e) => showToast(e.message || 'Clients could not be loaded', 'error')); }, [editing, showToast]);
  useEffect(() => {
    if (!key) return undefined;
    let live = true; const [sellerId, periodStart, periodEnd] = key.split('|');
    apiFetch(`/v1/admin/invoices/preview?${new URLSearchParams({ sellerId, periodStart, periodEnd, ...(editing ? { invoiceId: editing.id } : {}) })}`)
      .then((data) => { if (live) setFound({ key, data, error: '' }); }).catch((e) => { if (live) setFound({ key, data: null, error: e.message || 'The shipments could not be counted.' }); });
    return () => { live = false; };
  }, [key, editing]);
  useEffect(() => { const esc = (e) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc); }, [onClose]);
  const change = (set) => (e) => { set(e.target.value); setTyped({ count: null, freight: null }); };
  const own = key && found.key === key ? found.data : null;
  const count = typed.count ?? (own ? String(own.shipmentCount) : ''); const freight = typed.freight ?? (own ? (own.subtotalPaise / 100).toFixed(2) : '');
  const shipmentCount = /^\d+$/.test(count.trim()) ? Number(count) : 0; const subtotalPaise = /^\d+(\.\d{0,2})?$/.test(freight.trim()) ? Math.round(Number(freight) * 100) : 0;
  const gst = Math.floor(subtotalPaise * 18 / 100);
  const problem = !id ? '' : !datesOk ? 'The end date must be on or after the start date.' : found.key !== key ? '' : found.error || (own.overlaps ? `These dates are already on invoice ${own.overlaps}. Choose other dates.` : !own.shipmentCount && typed.count === null && typed.freight === null ? 'Nexgo has no shipments on these dates. Choose other dates, or type the numbers yourself.' : '');
  const save = async () => {
    if (!shipmentCount) return showToast('Type the number of shipments, 1 or more.', 'error');
    if (!subtotalPaise) return showToast('Type the freight amount in rupees, for example 171.00.', 'error');
    const changed = shipmentCount !== own.shipmentCount || subtotalPaise !== own.subtotalPaise;
    const body = { periodStart: from, periodEnd: to, ...(changed ? { typed: { shipmentCount, subtotalPaise } } : {}) };
    setBusy(true);
    try {
      const r = editing ? await apiFetch(`/v1/admin/invoices/${editing.id}`, { method: 'PUT', body }) : await apiFetch('/v1/admin/invoices/generate', { method: 'POST', body: { ...body, sellerId: id } });
      showToast(`Invoice ${r.invoice_number} saved as Draft: ${r.shipment_count} shipment${Number(r.shipment_count) === 1 ? '' : 's'}, ${money(r.total_paise)}. Check it, then click Issue.`); onClose(); onDone();
    } catch (e) { showToast(e.message || 'Could not save the invoice', 'error'); setBusy(false); }
  };
  const box = { height: 38, width: '100%', minWidth: 0, boxSizing: 'border-box', borderRadius: 8, border: `1px solid ${T.INPUT_BORDER}`, padding: '0 10px', background: T.SURFACE, color: T.TEXT, fontSize: 13.5 };
  const auto = { ...box, display: 'flex', alignItems: 'center', background: T.TABLE_HEAD_BG, borderColor: T.DIVIDER, color: T.TEXT_SECONDARY };
  const row = (label, field, hint) => <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'center', padding: '6px 0' }}><b style={{ flex: '0 0 130px', fontSize: 13, color: T.TEXT }}>{label}</b><div style={{ flex: '1 1 230px', minWidth: 0 }}>{field}</div><small style={{ flex: '0 1 170px', fontSize: 12, color: T.TEXT_MUTED }}>{hint}</small></div>;
  const hint = (isTyped, value) => (!own ? '' : isTyped ? `Nexgo's own number: ${value}` : 'Filled in by Nexgo, you can change it');
  const heading = (text) => <div style={{ fontSize: 11, fontWeight: 760, letterSpacing: '.06em', textTransform: 'uppercase', color: T.TEXT_MUTED, margin: '12px 0 2px' }}>{text}</div>;
  return <div role="dialog" aria-modal="true" aria-label={editing ? `Edit invoice ${editing.invoice_number}` : 'Create invoice manually'} style={{ position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(11,31,68,.5)', display: 'grid', placeItems: 'center', padding: 12 }}>
    <div style={{ ...CARD, width: 'min(620px, 100%)', maxHeight: 'calc(100dvh - 24px)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div style={{ padding: '14px 18px', borderBottom: `1px solid ${T.DIVIDER}`, color: T.TEXT, fontSize: 16, fontWeight: 760 }}>{editing ? `Edit invoice ${editing.invoice_number}` : 'Create invoice manually'}</div>
      <div style={{ overflowY: 'auto', flex: 1, minHeight: 0, padding: '2px 18px 14px' }}>
        {heading('You fill in')}
        {row('Client', editing ? <div style={auto}>{editing.seller_name}</div> : <select aria-label="Client for the invoice" value={id} onChange={change(setId)} style={box}><option value="">Select client</option>{sellers.map((x) => <option key={x.id} value={x.id}>{x.legal_name || x.name}{x.nexgo_code ? ` (${x.nexgo_code})` : ''}</option>)}</select>)}
        {row('Invoice period', <div style={{ display: 'flex', gap: 6, alignItems: 'center', color: T.TEXT_SECONDARY, fontSize: 13 }}><input aria-label="Invoice start date" type="date" max={isoDay(-1)} value={from} onChange={change(setFrom)} style={box} />to<input aria-label="Invoice end date" type="date" max={isoDay(-1)} value={to} onChange={change(setTo)} style={box} /></div>)}
        {row('Shipments', <input aria-label="Number of shipments" inputMode="numeric" value={count} disabled={!own} onChange={(e) => setTyped((x) => ({ ...x, count: e.target.value }))} style={box} />, hint(own && shipmentCount !== own.shipmentCount, own?.shipmentCount))}
        {row('Freight amount (₹)', <input aria-label="Freight amount in rupees" inputMode="decimal" value={freight} disabled={!own} onChange={(e) => setTyped((x) => ({ ...x, freight: e.target.value }))} style={box} />, hint(own && subtotalPaise !== own.subtotalPaise, money(own?.subtotalPaise)))}
        {problem && <div role="alert" style={{ margin: '6px 0', padding: '9px 12px', borderRadius: 8, border: `1px solid ${T.AMBER}`, color: T.AMBER, fontSize: 13, fontWeight: 650 }}>{problem}</div>}
        {heading('Nexgo fills in')}
        {row('Invoice number', <div style={auto}>{editing?.invoice_number || own?.invoiceNumber || '-'}</div>)}
        {row('Service type', <div style={auto}>Freight</div>)}
        {row('GST 18%', <div style={auto}>{money(gst)}</div>)}
        {row('Invoice amount', <div style={{ ...auto, color: T.TEXT, fontWeight: 760, fontSize: 15 }}>{money(subtotalPaise + gst)}</div>, 'Freight + GST')}
      </div>
      <div style={{ padding: '12px 18px', borderTop: `1px solid ${T.DIVIDER}`, display: 'flex', gap: 8, justifyContent: 'flex-end' }}><Button disabled={busy} onClick={onClose}>Cancel</Button><Button primary disabled={busy || !own || !!own.overlaps} onClick={save}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Save as Draft'}</Button></div>
    </div>
  </div>;
}

function GenerateCycle({ onDone }) {
  const { showToast } = useAppState();
  const [sellers, setSellers] = useState([]); const [id, setId] = useState(''); const [busy, setBusy] = useState(false);

  const [from, setFrom] = useState(() => isoDay(-6)); const [to, setTo] = useState(() => isoDay());
  useEffect(() => { adminApi.sellerOptions().then((x) => setSellers(x.items || [])).catch(() => {}); }, []);
  const generate = async () => {
    if (!id) return showToast('Choose a seller first.', 'error');
    setBusy(true);
    try { await apiFetch('/v1/admin/cod-remittances/generate', { method: 'POST', body: { sellerId: id, cycleStart: from, cycleEnd: to } }); showToast('COD cycle created: it is now Pending'); onDone(); }
    catch (e) { showToast(e.message || 'Could not create the cycle', 'error'); } finally { setBusy(false); }
  };
  const box = { height: 33, borderRadius: 8, border: `1px solid ${T.INPUT_BORDER}`, padding: '0 8px', background: T.SURFACE, color: T.TEXT };
  return <div style={{ ...CARD, padding: 14, marginBottom: 14, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}><b style={{ fontSize: 13, color: T.TEXT }}>Create a COD cycle</b><select aria-label="Seller for the cycle" value={id} onChange={(e) => setId(e.target.value)} style={box}><option value="">Select seller</option>{sellers.map((x) => <option key={x.id} value={x.id}>{x.legal_name || x.name}</option>)}</select><input aria-label="Cycle start" type="date" value={from} onChange={(e) => setFrom(e.target.value)} style={box} />to<input aria-label="Cycle end" type="date" value={to} onChange={(e) => setTo(e.target.value)} style={box} /><Button primary disabled={busy} onClick={generate}>{busy ? 'Creating…' : 'Create cycle'}</Button><small style={{ color: T.TEXT_MUTED, flexBasis: '100%' }}>Uses the seller&apos;s delivered COD shipments in that range. Charges are deducted; an overlapping cycle is refused.</small></div>;
}

// The full invoice, as the client gets it: a draft can only be issued from here, so it is always seen first.
function InvoiceCheck({ invoice, busy, onIssue, onEdit, onClose }) {
  const [data, setData] = useState(null); const [error, setError] = useState('');
  const draft = invoice.status === 'draft';
  useEffect(() => { let live = true; apiFetch(`/v1/admin/invoices/${invoice.id}/lines`).then((x) => { if (live) setData(x); }).catch((e) => { if (live) setError(e.message || 'The invoice could not be opened.'); }); return () => { live = false; }; }, [invoice.id]);
  useEffect(() => { const esc = (e) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc); }, [onClose]);
  const billed = data?.lines.filter((l) => l.state !== 'cancelled') || [];
  const problems = !data || !draft ? [] : [
    !data.seller.registered_address && 'The client\'s address is missing.',
    !data.company.address && 'NEXGO\'s address is missing.',
    billed.length !== Number(data.invoice.shipment_count) && `This invoice says ${data.invoice.shipment_count} shipments, but Nexgo has ${billed.length} for these dates. If you did not type this number yourself, click Edit to correct it.`,
  ].filter(Boolean);
  return <div role="dialog" aria-modal="true" aria-label={`Invoice ${invoice.invoice_number}`} onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(11,31,68,.5)', display: 'grid', placeItems: 'center', padding: 12 }}>
    <div onClick={(e) => e.stopPropagation()} style={{ ...CARD, width: 'min(820px, 100%)', maxHeight: 'calc(100dvh - 24px)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div style={{ padding: '14px 18px', borderBottom: `1px solid ${T.DIVIDER}` }}><b style={{ color: T.TEXT, fontSize: 15 }}>{draft ? 'Check this invoice before issuing it' : `Invoice ${invoice.invoice_number}`}</b><div style={{ color: T.TEXT_SECONDARY, fontSize: 12.5, marginTop: 3 }}>{invoice.seller_name} · {invoice.shipment_count} shipment{Number(invoice.shipment_count) === 1 ? '' : 's'} · {title(invoice.status)}</div></div>
      <div style={{ overflowY: 'auto', flex: 1, minHeight: 0 }}>
        {problems.length > 0 && <div role="alert" style={{ margin: '14px 18px 0', padding: '10px 14px', borderRadius: 8, border: `1px solid ${T.AMBER}`, color: T.AMBER, fontSize: 13, fontWeight: 650 }}>{problems.map((x) => <div key={x}>{x}</div>)}</div>}
        {error ? <p role="alert" style={{ padding: 30, color: T.RED }}>{error}</p> : !data ? <p style={{ padding: 30, color: T.TEXT_SECONDARY }}>Opening the invoice…</p> : <div className="mi-root mi-inbox" style={{ marginTop: problems.length ? 14 : 0 }}><style>{INVOICE_CSS}</style><MonthlyInvoiceSheet data={data} /></div>}
      </div>
      <div style={{ padding: '12px 18px', borderTop: `1px solid ${T.DIVIDER}`, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end' }}>
        {draft && <small style={{ color: T.TEXT_MUTED, marginRight: 'auto' }}>After issuing it cannot be edited, only deleted and made again.</small>}
        <Button onClick={onClose}>Close</Button>{draft && <><Button disabled={busy} onClick={onEdit}>Edit</Button><Button primary disabled={busy || !data} onClick={onIssue}>{busy ? 'Issuing…' : 'Issue invoice'}</Button></>}
      </div>
    </div>
  </div>;
}

export default function LiveAdminOperations({ activeId, mobile }) {
  const { showToast } = useAppState(); const [busy, setBusy] = useState(''); const [search, setSearch] = useState(''); const [searchLive, setSearchLive] = useState(''); const [rejecting, setRejecting] = useState(null); const [editing, setEditing] = useState(null) /* 'new', or the draft being edited */; const [checking, setChecking] = useState(null); const closeCheck = useCallback(() => setChecking(null), []); const closeForm = useCallback(() => setEditing(null), []); const [rejectReason, setRejectReason] = useState('');
  useEffect(() => { const t = window.setTimeout(() => setSearchLive(search.trim()), 300); return () => window.clearTimeout(t); }, [search]);
  const [path, base] = LISTS[activeId] || [];
  const list = usePagedNav({ path, query: [base, activeId === 'a-wallets' && searchLive ? `search=${encodeURIComponent(searchLive)}` : ''].filter(Boolean).join('&'), name: `admin-${activeId}`, defaultSize: 25, enabled: !!path });
  const load = list.reload; const items = list.started ? list.items : null;
  const decide = async (r, decision) => { setBusy(r.seller_id); try { await adminApi.kycDecision(r.seller_id, decision, decision === 'rejected' ? 'Please review submitted business documents.' : undefined); showToast(`KYC ${decision}`); load(); } catch (e) { showToast(e instanceof ApiError ? e.message : 'KYC action failed', 'error'); } finally { setBusy(''); } };
  const cod = async (r, action) => { let bankReference; let walletDeductionPaise; if (action === 'remit') { const bal = Number(r.wallet_balance_paise || 0); if (bal < 0) { const maxPaise = Math.min(-bal, Number(r.net_remitted_paise || 0)); const ans = await askText({ title: 'Deduct from wallet before paying', message: `${r.seller_name}'s wallet is ${money(bal)}. COD to pay: ${money(r.net_remitted_paise)}. Enter how many rupees to deduct (0 = none, maximum ${money(maxPaise)}). The rest is paid to the seller's bank.`, label: 'Deduct (₹)', placeholder: String(maxPaise / 100), confirmLabel: 'Next', minLength: 1 }); if (ans == null || ans === '') return; const rupees = Number(String(ans).replace(/[, ₹]/g, '')); if (!Number.isFinite(rupees) || rupees < 0 || rupees * 100 > maxPaise) { showToast(`Enter an amount between 0 and ${money(maxPaise)}.`, 'error'); return; } walletDeductionPaise = Math.round(rupees * 100); } bankReference =await askText({ title: 'Mark this payout as remitted', message: `Enter the bank transaction reference (UTR) of the transfer to ${r.seller_name}.`, label: 'Bank reference (UTR)', placeholder: 'e.g. HDFCR52026110612345', confirmLabel: 'Mark remitted', minLength: 4 }); if (!bankReference) return; } setBusy(r.id); try { await apiFetch(`/v1/admin/cod-remittances/${r.id}/${action}`, { method: 'POST', body: action === 'remit' ? { bankReference, ...(walletDeductionPaise !== undefined ? { walletDeductionPaise } : {}) } : {} }); showToast(action === 'approve' ? 'COD cycle approved' : 'COD cycle marked remitted'); load(); } catch (e) { const due = /NOT_DUE_UNTIL_(\d{4}-\d{2}-\d{2})/.exec(e.message || ''); showToast(due ? `Not due yet: this cycle can be paid on ${due[1]} (delivery date + payout days).` : e.message || 'COD action failed', 'error'); } finally { setBusy(''); } };
  const issue = async r => { setBusy(r.id); try { await apiFetch(`/v1/admin/invoices/${r.id}/issue`, { method: 'POST', body: {} }); showToast(`Invoice ${r.invoice_number} issued`); setChecking(null); load(); } catch (e) { showToast(e.message || 'Invoice could not be issued', 'error'); } finally { setBusy(''); } };
  const deleteInvoice = async (r) => {
    if (!(await askConfirm({ title: r.status === 'issued' ? 'Delete this issued invoice?' : 'Delete this draft invoice?', message: `${r.invoice_number}, ${r.seller_name}, ${money(r.total_paise)}. It is removed for you and the client${r.status === 'issued' ? ', who may already have downloaded it' : ''}. When you create an invoice for this client and month again, it gets the same number.`, confirmLabel: 'Delete invoice', danger: true }))) return;
    setBusy(r.id); try { await apiFetch(`/v1/admin/invoices/${r.id}`, { method: 'DELETE' }); showToast(`Invoice ${r.invoice_number} deleted`); load(); } catch (e) { showToast(e.message || 'Could not delete the invoice', 'error'); } finally { setBusy(''); }
  };
  const retry = async r => { setBusy(r.id); try { await adminApi.retryJob(r.id); showToast('Job retry queued'); load(); } catch (e) { showToast(e.message || 'Retry failed', 'error'); } finally { setBusy(''); } };
  const approve = async (r) => { setBusy(r.seller_id); try { const res = await adminApi.approveRegistration(r.seller_id); showToast(res.emailSent ? 'Approved. The seller has been emailed.' : 'Approved, but the email could not be sent. Let the seller know.', res.emailSent ? undefined : 'error'); load(); } catch (e) { showToast(e.message || 'Could not approve', 'error'); } finally { setBusy(''); } };
  const reject = async (r) => { const reason = rejectReason.trim(); if (reason.length < 3) { showToast('Give the seller a short reason.', 'error'); return; } setBusy(r.seller_id); try { const res = await adminApi.rejectRegistration(r.seller_id, reason); showToast(res.emailSent ? 'Rejected. The seller has been emailed.' : 'Rejected, but the email could not be sent.', res.emailSent ? undefined : 'error'); setRejecting(null); setRejectReason(''); load(); } catch (e) { showToast(e.message || 'Could not reject', 'error'); } finally { setBusy(''); } };
  const config = {
    'a-kyc': { title: 'KYC verification', intro: 'Review submitted seller identities and settlement details.', columns: ['Seller', 'Business identity', 'Settlement', 'Submitted', ''], cells: r => [<><b>{r.seller_name}</b><small>{r.entity_type}</small></>, <><b>{r.gst_applicable === false ? 'GST not applicable' : r.gstin}</b><small>PAN {r.pan}{r.id_proof_last4 || r.aadhaar_last4 ? ` · ${maskedIdProof(r.id_proof_type || 'aadhaar', r.id_proof_last4 || r.aadhaar_last4)}` : ''}</small></>, <><b>{r.bank_account_holder}</b><small>{r.bank_ifsc}</small></>, new Date(r.submitted_at).toLocaleString('en-IN'), <div style={{ display: 'flex', gap: 6 }}><a href={`/admin/sellers/${r.seller_id}`} target="_blank" rel="noreferrer" style={{ height: 33, padding: '0 12px', display: 'inline-flex', alignItems: 'center', border: `1px solid ${T.BORDER}`, borderRadius: 8, fontSize: 13, fontWeight: 650, color: T.TEXT, textDecoration: 'none' }}>View documents</a><Button primary disabled={busy === r.seller_id} onClick={() => decide(r, 'verified')}>Approve</Button><Button disabled={busy === r.seller_id} onClick={() => decide(r, 'rejected')}>Reject</Button></div>] },
    'a-wallets': { title: 'Seller wallets', intro: 'Live prepaid-wallet balances and recent financial activity across the platform.', columns: ['Seller', 'Balance', 'Entries', 'Last activity', 'Account state'], cells: r => [<b>{r.legal_name}</b>, <b style={{ color: Number(r.balance_paise) < 0 ? T.RED : T.TEXT }}>{money(r.balance_paise)}</b>, r.entry_count, r.last_activity_at ? new Date(r.last_activity_at).toLocaleString('en-IN') : 'No activity', <Pill tone={r.state === 'active' ? 'ok' : 'warn'}>{title(r.state)}</Pill>] },
    'a-cod': { title: 'COD settlements', intro: 'Review and release COD remittance cycles created from delivered shipments.', columns: ['Seller', 'Cycle', 'Shipments', 'Net COD', 'Due date', 'Wallet adjustment', 'Payout', 'Status', ''], cells: r => [<b>{r.seller_name}</b>, `${String(r.cycle_start).slice(0, 10)} → ${String(r.cycle_end).slice(0, 10)}`, r.shipment_count, money(r.net_remitted_paise), r.due_date ? String(r.due_date).slice(0, 10) : '—', Number(r.wallet_offset_paise) ? `−${money(r.wallet_offset_paise)}` : '—', r.payout_paise != null ? money(r.payout_paise) : 'On remit', <Pill tone={r.status === 'remitted' ? 'ok' : 'warn'}>{title(r.status)}</Pill>, r.status === 'pending' ? <Button primary disabled={busy === r.id} onClick={() => cod(r, 'approve')}>Approve</Button> : r.status === 'approved' ? <Button primary disabled={busy === r.id} onClick={() => cod(r, 'remit')}>Mark remitted</Button> : null] },
    'a-invoices': { title: 'Invoices', intro: 'Issue seller shipping invoices and queue the document generation flow.', columns: ['Invoice number', 'Seller', 'Service type', 'Invoice date', 'Invoice period', 'Shipments', 'GST', 'Invoice amount', 'Status', ''], className: 'nx-admin-invoices', cells: r => [<b className="nx-nowrap">{r.invoice_number}</b>, r.seller_name, 'Freight', dayText(r.issued_at || r.period_end), invoicePeriod(r), r.shipment_count, money(r.gst_paise), <b>{money(r.total_paise)}</b>, <button type="button" className="nx-peek" title="Open the full invoice" aria-label={`${title(r.status)}: open invoice ${r.invoice_number}`} onClick={() => setChecking(r)} style={{ border: 0, background: 'none', cursor: 'pointer' }}><Pill tone={r.status === 'issued' ? 'ok' : 'warn'}>{title(r.status)}</Pill></button>, <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>{r.status === 'draft' && <><Button primary disabled={busy === r.id} onClick={() => setChecking(r)}>Issue</Button><Button disabled={busy === r.id} onClick={() => setEditing(r)}>Edit</Button></>}<Button disabled={busy === r.id} onClick={() => deleteInvoice(r)}>Delete</Button></div>] },
    'a-jobs': { title: 'Background jobs', intro: 'Live operational jobs queued by channel sync, documents, and integrations.', columns: ['Job', 'Seller', 'State', 'Attempts', 'Queued', ''], cells: r => [<b>{title(r.job_type)}</b>, r.seller_name || 'Platform', <Pill tone={r.state === 'failed' ? 'bad' : r.state === 'queued' ? 'warn' : 'ok'}>{title(r.state)}</Pill>, r.attempts, new Date(r.queued_at).toLocaleString('en-IN'), r.state === 'failed' ? <Button primary disabled={busy === r.id} onClick={() => retry(r)}>Retry</Button> : null] },
    'a-audit': { title: 'Audit trail', intro: 'Immutable administrative activity across sellers, couriers, finance, and access.', columns: ['When', 'Actor', 'Action', 'Target', 'Workspace'], cells: r => [new Date(r.created_at).toLocaleString('en-IN'), r.actor_name || 'System', <b>{title(r.action)}</b>, `${r.target_type || '—'} ${r.target_id ? String(r.target_id).slice(0, 8) : ''}`, r.seller_name || 'Platform'] },
  }[activeId];
  if (!config) return null;
  return <div style={{ padding: mobile ? '14px 12px 42px' : '18px 28px 48px', maxWidth: '100%' }}><div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'end', gap: 12, marginBottom: 15 }}><div><div style={{ color: T.TEXT, fontWeight: 760, fontSize: 19 }}>{config.title}</div><div style={{ color: T.TEXT_SECONDARY, marginTop: 4, fontSize: 13 }}>{config.intro}</div></div><div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>{activeId === 'a-wallets' && <input aria-label="Search seller" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search seller name or Nexgo code" style={{ height: 33, width: 250, borderRadius: 8, border: `1px solid ${T.INPUT_BORDER}`, padding: '0 10px', background: T.SURFACE, color: T.TEXT, fontSize: 12.5 }} />}<Button onClick={load}>Refresh</Button></div></div>{activeId === 'a-cod' && <><PayoutDays /><GenerateCycle onDone={load} /></>}{activeId === 'a-invoices' && <><GenerateMonthlyInvoices onDone={load} /><div style={{ ...CARD, padding: 14, marginBottom: 14, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}><b style={{ fontSize: 13, color: T.TEXT }}>One client&apos;s invoice</b><span style={{ fontSize: 12.5, color: T.TEXT_SECONDARY }}>For emergencies: choose the client and dates, and change the shipments or freight if needed.</span><Button primary onClick={() => setEditing('new')}>Create invoice manually</Button></div>{editing && <ManualInvoice key={editing.id || 'new'} editing={editing === 'new' ? null : editing} onClose={closeForm} onDone={load} />}{checking && <InvoiceCheck key={checking.id} invoice={checking} busy={busy === checking.id} onIssue={() => issue(checking)} onEdit={() => { setChecking(null); setEditing(checking); }} onClose={closeCheck} />}</>}{items === null ? <div style={{ ...CARD, padding: 30, color: T.TEXT_SECONDARY }}>Loading operations…</div> : !items.length ? <div style={{ ...CARD, padding: 30, color: T.TEXT_SECONDARY }}>{list.error ? list.message : activeId === 'a-wallets' && searchLive ? `No seller matches "${searchLive}".` : 'No records need attention right now.'}</div> : <div style={{ ...CARD, overflow: 'hidden' }}><div style={{ overflowX: 'auto' }}><FitTable className={config.className} style={{ width: '100%', minWidth: 850, borderCollapse: 'collapse' }}><thead><tr>{config.columns.map(x => <th key={x} style={{ padding: '11px 14px', textAlign: 'left', background: T.TABLE_HEAD_BG, color: T.TEXT_MUTED, fontSize: 10.5, letterSpacing: '.07em', textTransform: 'uppercase' }}>{x}</th>)}</tr></thead><tbody>{items.map(r => <tr key={r.id || r.seller_id}>{config.cells(r).map((cell, i) => <td key={i} style={{ padding: '13px 14px', borderTop: `1px solid ${T.DIVIDER}`, color: T.TEXT_LABEL, fontSize: 13 }}>{cell}</td>)}</tr>)}</tbody></FitTable></div><Pagination page={list.page} pages={list.pages} size={list.size} total={list.total} loading={list.loading} onPage={list.setPage} onSize={list.setSize} noun="records" /></div>}</div>;
}
