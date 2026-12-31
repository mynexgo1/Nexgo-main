'use client';
import FitTable from './FitTable';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiFetch } from '@/lib/api';
import { useAppState } from '@/lib/AppStateContext';
import { FORMATS, saveRows } from '@/lib/exportFile';
import * as T from '@/lib/theme';
import { useAutoLoad } from '@/lib/useInfiniteList';
import { usePageNav } from '@/lib/usePageNav';
import { useClientPages } from '@/lib/useClientPages';

export const CARD = { background: 'var(--nx-surface)', border: `1px solid ${T.BORDER}`, borderRadius: 12 };
export const FIELD = { height: 38, boxSizing: 'border-box', border: `1px solid ${T.INPUT_BORDER}`, borderRadius: 8, background: T.SURFACE, color: T.TEXT, padding: '0 10px', fontSize: 13, outline: 'none' };
export const BLUE = '#3877fc';
export const inr = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const inr0 = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
export const kg = (g) => `${(Number(g || 0) / 1000).toFixed(2)} kg`;
export const dayText = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
// An invoice's period: the month when it covers the whole of it, else its exact days (an invoice made by hand can cover part of a month).
export const invoicePeriod = ({ period_start: a, period_end: b }) => {
  const lastDay = new Date(Date.UTC(Number(a.slice(0, 4)), Number(a.slice(5, 7)), 0)).toISOString().slice(0, 10);
  return a.endsWith('-01') && b === lastDay ? new Date(`${a}T00:00`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }) : `${dayText(`${a}T00:00`)} to ${dayText(`${b}T00:00`)}`;
};
export const dateTime = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
export const titleCase = (v = '') => String(v).replaceAll('_', ' ').replaceAll('-', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
// Accepts a day offset from today (isoDay(-7)) or a Date (isoDay(new Date()))
export const isoDay = (offset = 0) => { const d = offset instanceof Date ? offset : Math.abs(offset) > 1e6 ? new Date(offset) /* a timestamp */ : new Date(Date.now() + offset * 864e5); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };

// An AWB that opens that shipment on the Track page (detail panel + timeline). Used wherever an AWB is listed.
export function AwbLink({ awb, style }) {
  const { setTrackFocus, nav } = useAppState();
  if (!awb) return <span style={{ color: T.TEXT_MUTED, ...style }}>-</span>;
  return <button type="button" title="Open tracking" onClick={(e) => { e.stopPropagation(); setTrackFocus(awb); nav('shipments'); }} style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', color: BLUE, fontFamily: T.MONO, fontSize: 12, textDecoration: 'underline', textUnderlineOffset: 2, ...style }}>{awb}</button>;
}

// A small rotating ring (CSS keyframes in app/globals.css). Colour follows the text it sits in.
export function Spinner({ size = 16, color = 'currentColor' }) {
  return <span role="status" aria-label="Loading" style={{ display: 'inline-block', width: size, height: size, borderRadius: '50%', border: `2px solid ${color}`, borderRightColor: 'transparent', animation: 'nx-spin .7s linear infinite', flex: 'none' }} />;
}

// Determinate progress (value/total); with no total it shows a moving bar.
export function ProgressBar({ value = 0, total = 0, color = BLUE }) {
  const pct = total > 0 ? Math.min(100, Math.round((value / total) * 100)) : null;
  return (
    <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} style={{ height: 8, borderRadius: 4, background: T.BORDER, overflow: 'hidden' }}>
      <div style={{ height: '100%', width: pct === null ? '40%' : `${pct}%`, borderRadius: 4, background: color, transition: 'width .3s ease', animation: pct === null ? 'nx-indeterminate 1.1s ease-in-out infinite' : 'none' }} />
    </div>
  );
}

// Placeholder rows shown while a list loads its first batch or the next one (keeps the table from jumping).
export function TableSkeleton({ cols = 6, rows = 5 }) {
  return (
    <tbody aria-hidden>
      {Array.from({ length: rows }, (_, r) => (
        <tr key={r}>{Array.from({ length: cols }, (_, c) => <td key={c} style={{ padding: 12, borderTop: `1px solid ${T.DIVIDER}` }}><div style={{ height: 12, width: `${55 + ((r * 7 + c * 13) % 40)}%`, borderRadius: 6, background: 'var(--nx-divider)', opacity: 0.7 }} /></td>)}</tr>
      ))}
    </tbody>
  );
}

// Footer of a list that loads more as you scroll: "Showing 50 of 213", the next batch is requested when this comes into view,
// and the button is always there (keyboard, no IntersectionObserver, or a failed batch to retry).
export function LoadMore({ shown, total, hasMore, loading, loadingMore, error, onMore, noun = 'results' }) {
  const ref = useRef(null);
  useAutoLoad(ref, onMore, { enabled: hasMore && !loading && !loadingMore && !error });
  const count = total !== null && total !== undefined ? `Showing ${shown.toLocaleString('en-IN')} of ${Number(total).toLocaleString('en-IN')} ${noun}` : `Showing ${shown.toLocaleString('en-IN')} ${noun}`;
  return (
    <div ref={ref} style={{ padding: '12px 14px', display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center', flexWrap: 'wrap', borderTop: `1px solid ${T.DIVIDER}`, fontSize: 13, color: T.TEXT_SECONDARY }}>
      <span aria-live="polite">{loading ? 'Loading…' : count}{!hasMore && !loading && shown > 0 ? ' · that is everything' : ''}</span>
      {error && <span role="alert" style={{ color: T.RED }}>Could not load more.</span>}
      {(hasMore || error) && !loading && <Btn small loading={loadingMore} onClick={onMore}>{error ? 'Try again' : 'Load more'}</Btn>}
    </div>
  );
}

// Numbered pagination under a table: "Showing 51-100 of 292", items per page, First / Previous / 1 2 3 ... / Next / Last.
// Pairs with usePageNav / usePagedNav (lib/usePageNav.js). Hidden for an empty list.
const pageWindow = (page, pages) => {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const out = [1]; const lo = Math.max(2, page - 1); const hi = Math.min(pages - 1, page + 1);
  if (lo > 2) out.push('gap-a');
  for (let n = lo; n <= hi; n++) out.push(n);
  if (hi < pages - 1) out.push('gap-b');
  out.push(pages);
  return out;
};
export function Pagination({ page, pages, size, total, reachable, onPage, onSize, sizes = [15, 25, 50, 100, 1000], loading, noun = 'results' }) {
  if (total === undefined || total === null) return null;
  const from = total === 0 ? 0 : (page - 1) * size + 1; const to = Math.min(page * size, total);
  const btn = (label, target, { on = false, off = false, aria } = {}) => (
    <button key={aria || label} type="button" disabled={off || loading} aria-label={aria} aria-current={on ? 'page' : undefined} onClick={() => onPage(target)}
      style={{ minWidth: 32, height: 32, padding: '0 9px', borderRadius: 7, border: `1px solid ${on ? T.NAVY : T.BORDER}`, background: on ? T.NAVY : T.SURFACE, color: on ? '#fff' : T.TEXT, fontSize: 12.5, fontWeight: on ? 750 : 600, cursor: off || loading ? 'default' : 'pointer', opacity: off ? 0.45 : 1 }}>{label}</button>
  );
  return (
    <nav aria-label="Pagination" style={{ padding: '12px 14px', display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', flexWrap: 'wrap', borderTop: `1px solid ${T.DIVIDER}`, fontSize: 13, color: T.TEXT_SECONDARY }}>
      <span aria-live="polite">{loading ? 'Loading…' : total === 0 ? `No ${noun}` : `Showing ${from.toLocaleString('en-IN')}-${to.toLocaleString('en-IN')} of ${Number(total).toLocaleString('en-IN')} ${noun}`}{reachable !== undefined && reachable < total ? ` (the newest ${Number(reachable).toLocaleString('en-IN')} can be paged; use the filters or search for older ones)` : ''}</span>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginRight: 8 }}>Items per page
          <select value={size} onChange={(e) => onSize(Number(e.target.value))} style={{ height: 32, borderRadius: 7, border: `1px solid ${T.BORDER}`, background: T.SURFACE, color: T.TEXT, fontSize: 12.5, padding: '0 6px' }}>{sizes.map((n) => <option key={n} value={n}>{n}</option>)}</select>
        </label>
        {btn('First', 1, { off: page <= 1, aria: 'Go to first page' })}
        {btn('Previous', page - 1, { off: page <= 1, aria: 'Go to previous page' })}
        {pageWindow(page, pages).map((n) => (typeof n === 'string' ? <span key={n} aria-hidden style={{ padding: '0 2px' }}>...</span> : btn(String(n), n, { on: n === page, aria: `Page ${n}` })))}
        {btn('Next', page + 1, { off: page >= pages, aria: 'Go to next page' })}
        {btn('Last', pages, { off: page >= pages, aria: 'Go to last page' })}
        <span style={{ marginLeft: 6 }}>Page {page} of {pages.toLocaleString('en-IN')}</span>
      </div>
    </nav>
  );
}

export function Btn({ children, onClick, primary, danger, disabled, loading, small, type = 'button', style }) {
  const off = disabled || loading;
  return <button type={type} disabled={off} aria-busy={loading || undefined} onClick={onClick} style={{ height: small ? 32 : 38, padding: `0 ${small ? 11 : 16}px`, borderRadius: 8, border: `1px solid ${primary ? BLUE : danger ? T.RED : T.BORDER}`, background: primary ? BLUE : danger ? T.RED : T.SURFACE, color: primary || danger ? '#fff' : T.TEXT, fontWeight: 700, fontSize: small ? 12.5 : 13.5, cursor: loading ? 'progress' : disabled ? 'not-allowed' : 'pointer', opacity: off ? 0.65 : 1, whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8, ...style }}>{loading && <Spinner size={14} />}{children}</button>;
}

export function Pill({ children, color = T.GREEN, bg }) {
  return <span style={{ display: 'inline-block', padding: '4px 9px', borderRadius: 6, background: bg || `${color}18`, color, fontSize: 11.5, fontWeight: 700, whiteSpace: 'nowrap' }}>{children}</span>;
}

export function Stat({ label, value, note, color = BLUE }) {
  return <div style={{ ...CARD, padding: 14, borderTop: `3px solid ${color}` }}><span style={{ fontSize: 11.5, color: T.TEXT_MUTED }}>{label}</span><b style={{ display: 'block', fontSize: 22, color: T.TEXT, marginTop: 3 }}>{value}</b>{note && <small style={{ color: T.TEXT_MUTED, fontSize: 11 }}>{note}</small>}</div>;
}

export function Pager({ page, pages, total, pageSize, onPage, loading }) {
  return (
    <div style={{ padding: '12px 14px', display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center', flexWrap: 'wrap', borderTop: `1px solid ${T.DIVIDER}`, fontSize: 13, color: T.TEXT_SECONDARY }}>
      <span>{total ? `Showing ${(page - 1) * pageSize + 1} to ${Math.min(page * pageSize, total)} of ${total}` : 'Showing 0 results'}</span>
      <div style={{ display: 'flex', gap: 6 }}><Btn small disabled={page <= 1 || loading} onClick={() => onPage(page - 1)}>‹ Prev</Btn><span style={{ alignSelf: 'center', fontSize: 12.5 }}>Page {page} of {pages}</span><Btn small disabled={page >= pages || loading} onClick={() => onPage(page + 1)}>Next ›</Btn></div>
    </div>
  );
}

/** `paged="name"` shows the rows a page at a time with the usual page control (for lists whose rows are all here already). */
export function Table({ rows, paged, noun, ...rest }) {
  const { items, pager } = useClientPages(rows, paged || 'table');
  if (!paged) return <TableRows rows={rows} {...rest} />;
  return <><TableRows rows={items} {...rest} />{rows.length > 0 && !rest.loading && !rest.error && <Pagination {...pager} noun={noun} />}</>;
}

function TableRows({ columns, rows, loading, error, empty = 'Nothing to show yet.', minWidth = 760, rowKey, className }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <FitTable className={className} style={{ width: '100%', minWidth, borderCollapse: 'collapse' }}>
        <thead><tr>{columns.map((c) => <th key={c.h} style={{ padding: '10px 12px', textAlign: c.right ? 'right' : 'left', fontSize: 10.5, letterSpacing: '.06em', textTransform: 'uppercase', color: T.TEXT_MUTED, background: T.TABLE_HEAD_BG, fontWeight: 800, whiteSpace: 'nowrap' }}>{c.h}</th>)}</tr></thead>
        <tbody>
          {error && <tr><td colSpan={columns.length} style={{ padding: 24, color: T.RED, fontSize: 13 }}>{error}</td></tr>}
          {!error && loading && <tr><td colSpan={columns.length} style={{ padding: 28, textAlign: 'center', color: T.TEXT_MUTED, fontSize: 13 }}>Loading…</td></tr>}
          {!error && !loading && !rows.length && <tr><td colSpan={columns.length} style={{ padding: 32, textAlign: 'center', color: T.TEXT_SECONDARY, fontSize: 13 }}>{empty}</td></tr>}
          {!error && !loading && rows.map((r, i) => <tr key={rowKey ? rowKey(r) : r.id || i}>{columns.map((c) => <td key={c.h} style={{ padding: '12px', borderTop: `1px solid ${T.DIVIDER}`, fontSize: 13, color: T.TEXT_LABEL, textAlign: c.right ? 'right' : 'left', whiteSpace: c.wrap ? 'normal' : 'nowrap' }}>{c.cell(r, i)}</td>)}</tr>)}
        </tbody>
      </FitTable>
    </div>
  );
}

// Server-paged list with date / type / AWB filters ("Apply" / "Clear" like the billing screens) and CSV / Excel export of
// every row matching the applied filters. `children(data)` renders anything that sits above the table (summary cards).
export function ListTab({ path, filters = [], columns, exportColumns, exportName, empty, pageSize = 10, children, toolbar, minWidth }) {
  const { showToast } = useAppState();
  const blank = useMemo(() => ({ from: '', to: '', type: 'all', q: '', status: '' }), []);
  const [draft, setDraft] = useState(blank);
  const [applied, setApplied] = useState(blank);
  const [format, setFormat] = useState('csv');
  const [busy, setBusy] = useState(false);
  const [extra, setExtra] = useState({}); // whatever else the first answer carries (balance, totals) for the cards above the table

  const buildQuery = useCallback((page, size) => {
    const p = new URLSearchParams({ page: String(page), pageSize: String(size) });
    if (applied.from) p.set('from', applied.from); if (applied.to) p.set('to', applied.to);
    if (filters.includes('type') && applied.type !== 'all') p.set('type', applied.type);
    if (filters.includes('q') && applied.q.trim()) p.set('q', applied.q.trim());
    if (filters.includes('status') && applied.status) p.set('status', applied.status);
    return p;
  }, [applied, filters]);
  // One numbered page at a time (the filters start again at page 1).
  const list = usePageNav({
    name: path, defaultSize: 25,
    deps: [path, applied, filters.join(',')],
    fetchPage: (page, size) => apiFetch(`${path}?${buildQuery(page, size)}`).then((x) => { const { items: _items, ...rest } = x; setExtra(rest); return { items: x.items || [], total: x.total ?? (x.items || []).length }; }),
  });
  const rows = list.items;
  const error = list.error ? (list.error.status === 401 ? 'Sign in to view this data.' : list.error.message || 'Could not load this data.') : '';
  const data = { ...extra, items: rows, total: list.total ?? 0, error };
  const apply = () => { if (draft.from && draft.to && draft.to < draft.from) return showToast('The end date must be on or after the start date.', 'error'); setApplied(draft); };
  const clear = () => { setDraft(blank); setApplied(blank); };

  const exportAll = async () => {
    setBusy(true);
    try {
      const all = [];
      for (let pg = 1; pg <= 50; pg++) { const x = await apiFetch(`${path}?${buildQuery(pg, 100)}`); all.push(...(x.items || [])); if (pg >= (x.pages || 1)) break; }
      if (!all.length) { showToast('Nothing to export for these filters.', 'error'); return; }
      await saveRows([exportColumns.map((c) => c.h), ...all.map((r, i) => exportColumns.map((c) => c.value(r, i)))], `${exportName}-${isoDay()}`, format, exportName.slice(0, 30));
      showToast(`Exported ${all.length} rows (${format === 'xlsx' ? 'Excel' : 'CSV'})`);
    } catch (e) { showToast(e.message || 'Export failed', 'error'); } finally { setBusy(false); }
  };

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <input aria-label="From date" type="date" style={FIELD} value={draft.from} max={draft.to || undefined} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
        <span style={{ color: T.TEXT_MUTED }}>–</span>
        <input aria-label="To date" type="date" style={FIELD} value={draft.to} min={draft.from || undefined} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
        {filters.includes('type') && <select aria-label="Type" style={FIELD} value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value })}><option value="all">Show all</option><option value="shipping">Shipping</option><option value="recharge">Recharge</option><option value="dispute">Weight dispute</option><option value="refund">Cancellation refund</option><option value="credit">Credits only</option><option value="debit">Debits only</option></select>}
        {filters.includes('q') && <input aria-label="AWB numbers" style={{ ...FIELD, width: 240 }} placeholder="AWB no(s) separated by comma" value={draft.q} onChange={(e) => setDraft({ ...draft, q: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && apply()} />}
        <Btn primary small onClick={apply}>Apply</Btn>
        <Btn small onClick={clear}>Clear</Btn>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          {toolbar}
          <select aria-label="Export format" style={FIELD} value={format} onChange={(e) => setFormat(e.target.value)}>{FORMATS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
          <Btn onClick={exportAll} disabled={busy}>⤓ Export</Btn>
        </div>
      </div>
      {children && children(data)}
      <section style={{ ...CARD, overflow: 'hidden' }}>
        <Table columns={columns} rows={rows} loading={list.loading} error={error} empty={empty} minWidth={minWidth} />
        <Pagination page={list.page} pages={list.pages} size={list.size} total={list.total} loading={list.loading && !rows.length} onPage={list.setPage} onSize={list.setSize} />
      </section>
    </div>
  );
}

const EYE = <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" /><circle cx="12" cy="12" r="3" /></svg>;

// Eye icon that shows the full text on hover or keyboard focus, so the table stays narrow. Drawn in a portal so the table's scroll box cannot clip it.
export function Peek({ label, title, text, color = T.TEXT_MUTED }) {
  const [at, setAt] = useState(null);
  const show = (e) => { const b = e.currentTarget.getBoundingClientRect(); setAt({ top: b.bottom + 6, left: Math.max(8, Math.min(b.left - 8, window.innerWidth - 280)) }); };
  const hide = () => setAt(null);
  return (
    <span style={{ display: 'inline-block', flex: 'none', marginLeft: 6, verticalAlign: 'middle' }} onClick={(e) => e.stopPropagation()}>
      <button type="button" className="nx-peek" aria-label={label} onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide} style={{ border: 0, background: 'transparent', padding: 0, cursor: 'help', color, lineHeight: 0 }}>{EYE}</button>
      {at && createPortal(<span role="tooltip" style={{ position: 'fixed', top: at.top, left: at.left, zIndex: 130, width: 260, padding: '10px 12px', borderRadius: 8, background: T.SURFACE, border: `1px solid ${T.BORDER}`, boxShadow: '0 8px 24px rgba(8,16,30,.14)', color: T.TEXT, fontSize: 12.5, fontWeight: 500, lineHeight: 1.45, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
        {title && <b style={{ display: 'block', marginBottom: 2 }}>{title}</b>}{text}
      </span>, document.body)}
    </span>
  );
}

// Product Details column (Track, Admin > All shipments): names and SKUs stay on one line each; the eye lists every product with its own SKU and quantity.
export const ONE_LINE = { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 1, overflow: 'hidden', wordBreak: 'break-all' };
// Orders without a SKU are saved with a placeholder (manual and bulk: CUSTOM, Shopify: NA, or MULTI for its "n more items" line); it is shown as "-".
const NO_SKU = ['CUSTOM', 'NA', 'MULTI'];
const PEEK_ITEMS = 10; // the pop-up cannot be scrolled
export function ProductCell({ r }) {
  const list = (r.item_list || []).map((i) => ({ ...i, sku: !i.sku || NO_SKU.includes(i.sku) ? '-' : i.sku }));
  if (!list.length) return <span style={{ color: T.TEXT_MUTED }}>—</span>;
  const skus = [...new Set(list.map((i) => i.sku))].filter((s) => s !== '-').sort().join(', ') || '-';
  const line = { display: 'block', marginTop: 3, color: T.TEXT_SECONDARY, fontSize: 12.5 };
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'nowrap', alignItems: 'center' }}>
        <b style={ONE_LINE}>{r.product_names}</b>
        <Peek
          label={`Products in ${r.order_number}: ${list.map((i) => `${i.name}, SKU ${i.sku}, quantity ${i.quantity}`).join('; ')}`}
          title={`Products in ${r.order_number}`}
          color={T.ACCENT}
          text={<>
            {list.slice(0, PEEK_ITEMS).map((i, n) => (
              <span key={n} style={{ display: 'block', marginTop: 6, paddingTop: 6, borderTop: `1px solid ${T.DIVIDER}` }}>
                {i.name}<span style={{ display: 'block', color: T.TEXT_SECONDARY, fontSize: 12 }}>QTY: {i.quantity} · SKU: {i.sku}</span>
              </span>
            ))}
            {list.length > PEEK_ITEMS && <span style={{ display: 'block', marginTop: 6 }}>+ {list.length - PEEK_ITEMS} more</span>}
          </>}
        />
      </div>
      <small style={line}>QTY: {r.quantity}</small>
      <small style={{ ...line, ...ONE_LINE }}>SKU: {skus}</small>
    </>
  );
}
