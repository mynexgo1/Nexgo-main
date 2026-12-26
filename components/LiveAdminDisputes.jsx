'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { apiFetch, ApiError } from '@/lib/api';
import { useAppState } from '@/lib/AppStateContext';
import { FORMATS, saveRows } from '@/lib/exportFile';
import * as T from '@/lib/theme';
import { usePagedNav } from '@/lib/usePageNav';
import { BLUE, Btn, CARD, FIELD, Pagination, Pill, Table, dayText, inr, isoDay, kg } from './Kit';

const STATUS = { open: ['Awaiting seller', '#C2410C'], disputed: ['Needs decision', BLUE], accepted: ['Accepted by seller', '#6B7280'], won: ['Won', T.GREEN], lost: ['Lost', T.RED], withdrawn: ['Withdrawn', '#6B7280'] };
const TABS = [['', 'All'], ['disputed', 'Needs decision'], ['open', 'Awaiting seller'], ['won', 'Won'], ['lost', 'Lost'], ['accepted', 'Accepted'], ['withdrawn', 'Withdrawn']];

// Admin side of weight management: every seller's discrepancy; the admin records the courier's final decision.
export default function LiveAdminDisputes({ mobile }) {
  const { showToast } = useAppState();
  const [status, setStatus] = useState(''); const [qInput, setQInput] = useState(''); const [q, setQ] = useState('');
  const [tick, setTick] = useState(0);
  const [dialog, setDialog] = useState(null); const [outcome, setOutcome] = useState('won'); const [note, setNote] = useState(''); const [busy, setBusy] = useState(false); const [format, setFormat] = useState('csv');

  useEffect(() => { const t = window.setTimeout(() => { setQ(qInput.trim()); }, 300); return () => window.clearTimeout(t); }, [qInput]);
  const params = useMemo(() => { const p = new URLSearchParams(); if (status) p.set('status', status); if (q) p.set('q', q); return p; }, [status, q]);
  const list = usePagedNav({ path: '/v1/admin/weight-disputes', query: params.toString(), defaultSize: 25, tick });
  const data = { items: list.items, total: list.total ?? 0, counts: list.extra.counts || {}, error: list.error ? (list.error.status === 401 || list.error.status === 403 ? 'Sign in as a platform administrator.' : list.message) : '' };
  const loading = list.loading; const c = data.counts;
  const openDialog = (row) => { setDialog(row); setOutcome('won'); setNote(''); };

  const submit = async () => {
    setBusy(true);
    try { await apiFetch(`/v1/admin/weight-disputes/${dialog.id}/resolve`, { method: 'POST', body: { outcome, note: note.trim() || undefined } }); showToast(outcome === 'won' ? 'Dispute marked as won. The seller is not charged.' : `Dispute marked as lost. ${inr(dialog.additional_charge_paise)} debited from the seller wallet.`); setDialog(null); setTick((t) => t + 1); }
    catch (e) { showToast(e instanceof ApiError ? e.message : 'Could not record the decision', 'error'); } finally { setBusy(false); }
  };
  // Pull the couriers' own weight disputes now (the worker also does it every 30 minutes).
  // The courier's weight report (couriers without a disputes API): a sheet with an AWB column and a charged-weight column, headed "(kg)" or "(g)".
  const fileRef = useRef(null);
  const importReport = async (file) => {
    if (!file) return;
    setBusy(true);
    try {
      const book = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const grid = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, defval: '', blankrows: false });
      const head = (grid[0] || []).map((c) => String(c).toLowerCase());
      const awbCol = head.findIndex((h) => /awb|waybill|tracking/.test(h)); const wCol = head.findIndex((h) => /weight/.test(h)); const extraCol = head.findIndex((h) => /amount|charge|₹|inr/.test(h));
      if (awbCol < 0 || wCol < 0) return showToast('The sheet needs an "AWB" column and a "Charged weight (kg)" or "(g)" column.', 'error');
      const perUnit = /kg/.test(head[wCol]) ? 1000 : 1;
      const rows = grid.slice(1).map((x) => ({ awb: String(x[awbCol]).trim(), chargedWeightG: Math.round(Number(x[wCol]) * perUnit), courierExtraPaise: extraCol >= 0 ? Math.round(Number(x[extraCol] || 0) * 100) : 0 }))
        .filter((x) => x.awb && x.chargedWeightG > 0);
      if (!rows.length) return showToast('No rows with an AWB and a weight in that sheet.', 'error');
      const r = await apiFetch('/v1/admin/weight-disputes/import', { method: 'POST', body: { rows } });
      showToast(`${rows.length} rows read: ${r.created} new disputes, ${r.skipped} within the declared weight, ${r.unchanged} already raised${r.unmatched ? `, ${r.unmatched} AWBs not found` : ''}${r.failed ? `, ${r.failed} failed` : ''}.`);
      setTick((t) => t + 1);
    } catch (e) { showToast(e instanceof ApiError ? e.message : 'Could not read that weight report', 'error'); } finally { setBusy(false); }
  };
  const template = () => saveRows([['AWB', 'Charged weight (kg)', 'Courier extra charge (INR)']], 'courier-weight-report-template', format, 'Weights');

  const syncNow = async () => {
    setBusy(true);
    try {
      const r = await apiFetch('/v1/admin/weight-disputes/sync', { method: 'POST', body: {} });
      showToast(`Read ${r.read} courier disputes: ${r.created} new, ${r.settled} settled${r.unmatched ? `, ${r.unmatched} not matched to a NEXGO shipment` : ''}.${r.courierOnlyCount ? ` ${r.courierOnlyCount} disputes (${inr(r.courierOnlyPaise)}) cost NEXGO itself: the seller's rate card has no price for the extra weight. Raise them on the courier's dashboard.` : ''}`);
      setTick((t) => t + 1);
    } catch (e) { showToast(e instanceof ApiError ? e.message : 'Could not sync weight disputes', 'error'); } finally { setBusy(false); }
  };
  const exportAll = async () => {
    setBusy(true);
    try {
      const p = new URLSearchParams(params); p.set('pageSize', '100'); const all = [];
      for (let pg = 1; pg <= 50; pg++) { p.set('page', String(pg)); const x = await apiFetch(`/v1/admin/weight-disputes?${p}`); all.push(...x.items); if (pg >= x.pages) break; }
      if (!all.length) return showToast('Nothing to export.', 'error');
      await saveRows([['Seller', 'Order', 'AWB', 'Courier', 'Declared g', 'Billed g', 'Extra charge INR', 'Status', 'Raised', 'Respond by', 'Seller note', 'Decision note'], ...all.map((r) => [r.seller_name, r.order_number, r.awb, r.courier_name, r.declared_weight_g, r.billed_weight_g, r.additional_charge_paise / 100, r.status, dayText(r.raised_at), dayText(r.dispute_deadline), r.seller_notes || '', r.courier_notes || ''])], `weight-disputes-${isoDay()}`, format, 'Disputes');
      showToast(`Exported ${all.length} disputes`);
    } catch (e) { showToast(e.message || 'Export failed', 'error'); } finally { setBusy(false); }
  };

  return (
    <div style={{ padding: mobile ? '14px 12px 42px' : '18px 28px 48px', maxWidth: 1560, margin: '0 auto' }}>
      <div style={{ display: 'grid', gridTemplateColumns: mobile ? 'repeat(2,1fr)' : 'repeat(5,1fr)', gap: 12, marginBottom: 14 }}>
        {[['Needs decision', c.disputed?.n ?? 0, BLUE], ['Awaiting seller', c.open?.n ?? 0, '#F58220'], ['Won', c.won?.n ?? 0, T.GREEN], ['Lost', c.lost?.n ?? 0, T.RED], ['Disputed value', inr(c.disputed?.amountPaise ?? 0), '#6D28D9']].map(([l, v, col]) => <div key={l} style={{ ...CARD, padding: 14, borderTop: `3px solid ${col}`, background: 'var(--ops-surface)' }}><span style={{ fontSize: 11.5, color: T.TEXT_MUTED }}>{l}</span><b style={{ display: 'block', fontSize: 22, color: T.TEXT, marginTop: 3 }}>{v}</b></div>)}
      </div>
      <section style={{ ...CARD, background: 'var(--ops-surface)' }}>
        <div role="tablist" style={{ display: 'flex', gap: 4, padding: '4px 14px 0', borderBottom: `1px solid ${T.DIVIDER}`, overflowX: 'auto' }}>
          {TABS.map(([id, label]) => <button key={id || 'all'} role="tab" aria-selected={status === id} type="button" onClick={() => setStatus(id)} style={{ padding: '12px 14px', border: 0, borderBottom: `3px solid ${status === id ? BLUE : 'transparent'}`, background: 'transparent', color: status === id ? BLUE : T.TEXT_SECONDARY, fontWeight: status === id ? 800 : 600, fontSize: 13.5, cursor: 'pointer', whiteSpace: 'nowrap' }}>{label}</button>)}
        </div>
        <div style={{ padding: 14, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input aria-label="Search" style={{ ...FIELD, flex: '1 1 240px' }} placeholder="Search seller, AWB or order…" value={qInput} onChange={(e) => setQInput(e.target.value)} />
          <select aria-label="Export format" style={FIELD} value={format} onChange={(e) => setFormat(e.target.value)}>{FORMATS.map(([id, l]) => <option key={id} value={id}>{l}</option>)}</select><Btn onClick={exportAll} disabled={busy}>⤓ Export</Btn><Btn onClick={template} disabled={busy}>Template</Btn><Btn onClick={() => fileRef.current?.click()} disabled={busy}>⤒ Upload courier weights</Btn><input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; importReport(f); }} /><Btn primary onClick={syncNow} disabled={busy}>{busy ? 'Working…' : '↻ Sync from couriers'}</Btn>
        </div>
        <Table loading={loading} error={data.error} rows={data.items} minWidth={1000} empty="No weight disputes in this view."
          columns={[
            { h: 'Seller', cell: (r) => <b>{r.seller_name}</b> }, { h: 'Order / AWB', cell: (r) => <span><b style={{ color: BLUE }}>{r.order_number}</b><small style={{ display: 'block', fontFamily: T.MONO, color: T.TEXT_MUTED }}>{r.awb}</small></span> }, { h: 'Courier', cell: (r) => r.courier_name },
            { h: 'Declared → Billed', cell: (r) => <span>{kg(r.declared_weight_g)} → <b>{kg(r.billed_weight_g)}</b></span> }, { h: 'Extra charge', cell: (r) => <span><b>{inr(r.additional_charge_paise)}</b>{r.courier_extra_paise != null && <small style={{ display: 'block', color: T.TEXT_MUTED }} title={r.charge_basis === 'courier_amount' ? 'No rate-card row for this courier: the seller is charged the courier amount' : 'Seller charge from the seller rate card; below is what the aggregator holds from NEXGO'}>courier holds {inr(r.courier_extra_paise)}{r.charge_basis === 'courier_amount' ? ' · no rate row' : ''}</small>}</span> },
            { h: 'Courier status', cell: (r) => r.aggregator ? <span style={{ fontSize: 12.5 }}><b>{r.courier_status || '—'}</b><small style={{ display: 'block', color: T.TEXT_MUTED, fontFamily: T.MONO }}>{r.aggregator} {r.external_ref || ''}</small></span> : <span style={{ color: T.TEXT_MUTED }}>manual</span> },
            { h: 'Seller note', wrap: true, cell: (r) => <span style={{ display: 'inline-block', maxWidth: 240, color: T.TEXT_SECONDARY }}>{r.seller_notes || '—'}</span> }, { h: 'Respond by', cell: (r) => dayText(r.dispute_deadline) },
            { h: 'Status', cell: (r) => { const [l, col] = STATUS[r.status] || [r.status, T.TEXT]; return <Pill color={col}>{l}</Pill>; } },
            { h: 'Action', cell: (r) => (r.status === 'disputed' ? <span><Btn small primary onClick={() => openDialog(r)}>Record decision</Btn>{r.aggregator && <small style={{ display: 'block', color: T.TEXT_MUTED, marginTop: 4, maxWidth: 190 }}>Raise it on {r.aggregator}&apos;s dashboard first; its decision is picked up by itself.</small>}</span> : <span style={{ color: T.TEXT_MUTED }}>—</span>) },
          ]} />
        <Pagination page={list.page} pages={list.pages} size={list.size} total={list.total} loading={list.loading && !list.items.length} onPage={list.setPage} onSize={list.setSize} noun="results" />
      </section>

      {dialog && (
        <div role="dialog" aria-modal="true" aria-label="Record courier decision" onClick={() => setDialog(null)} style={{ position: 'fixed', inset: 0, zIndex: 70, background: 'rgba(8,16,30,.5)', display: 'grid', placeItems: 'center', padding: 16 }}>
          <div onClick={(e) => e.stopPropagation()} style={{ ...CARD, width: 'min(100%, 480px)', padding: 22, background: 'var(--ops-surface)' }}>
            <b style={{ fontSize: 17, color: T.TEXT }}>Courier decision · {dialog.order_number}</b>
            <p style={{ margin: '6px 0 14px', color: T.TEXT_SECONDARY, fontSize: 13 }}>{dialog.seller_name} · {dialog.courier_name} · extra charge {inr(dialog.additional_charge_paise)}</p>
            {[['won', 'Seller wins', 'The courier withdrew the extra charge. The seller pays nothing.'], ['lost', 'Seller loses', `The charge stands. ${inr(dialog.additional_charge_paise)} is debited from the seller wallet.`]].map(([id, t, h]) => <label key={id} style={{ display: 'flex', gap: 10, padding: '10px 12px', marginBottom: 8, borderRadius: 9, border: `1px solid ${outcome === id ? BLUE : T.BORDER}`, cursor: 'pointer' }}><input type="radio" name="outcome" checked={outcome === id} onChange={() => setOutcome(id)} style={{ marginTop: 3 }} /><span><b style={{ color: T.TEXT, fontSize: 13.5 }}>{t}</b><small style={{ display: 'block', color: T.TEXT_MUTED }}>{h}</small></span></label>)}
            <textarea style={{ ...FIELD, width: '100%', height: 70, padding: 10, resize: 'vertical', marginTop: 4 }} maxLength={1000} placeholder="Courier's response / note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
            <div style={{ marginTop: 16, display: 'flex', justifyContent: 'flex-end', gap: 10 }}><Btn onClick={() => setDialog(null)}>Cancel</Btn><Btn primary={outcome === 'won'} danger={outcome === 'lost'} disabled={busy} onClick={submit}>{busy ? 'Saving…' : outcome === 'won' ? 'Mark as won' : 'Mark as lost and debit'}</Btn></div>
          </div>
        </div>
      )}
    </div>
  );
}
