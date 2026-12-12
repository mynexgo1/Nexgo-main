'use client';

// Courier chooser for Admin > Assign courier & rates. It replaces a native <select>, which the browser sizes to its LONGEST option
// ("Shreeji-Enterprises-ONDC (Hyperlocal) · via shiprocket"), so the Courier column and the whole configuration card stretched.
// The trigger always fills its cell and cuts long names with an ellipsis; the list opens in a floating panel (portal to <body>, so the
// table's horizontal scroller neither clips it nor grows with it). Search, grouping by courier company, Air/Surface and aggregator tags,
// keyboard (arrows, Enter, Escape). International, hyperlocal and reverse services sit in a separate group at the end.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const BLUE = 'var(--ac, #3877fc)';
const PANEL_W = 420;
const PANEL_MAX_H = 380;

const kindOf = (s) => (s.type === 'reverse' || /reverse/i.test(s.name) ? 'Reverse'
  : /\(international\)/i.test(s.name) ? 'International'
    : s.type === 'express' || /\(hyperlocal\)/i.test(s.name) ? 'Hyperlocal' : null);
const cleanName = (s) => s.name.replace(/\s*\((international|hyperlocal)\)\s*$/i, '');
const label = (v) => String(v || '').replace(/^./, (c) => c.toUpperCase());

function Tag({ children, tone = 'grey' }) {
  const tones = { grey: ['#EEF1F6', '#55617A'], blue: ['#EAF1FF', '#2A5FD0'], amber: ['#FFF4E0', '#9B6500'] };
  const [bg, fg] = tones[tone] || tones.grey;
  return <span style={{ flex: 'none', fontSize: 10.5, fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: bg, color: fg, whiteSpace: 'nowrap' }}>{children}</span>;
}

export default function CourierPicker({ services, value, onChange, placeholder = 'Choose courier' }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState(null);
  const triggerRef = useRef(null); const panelRef = useRef(null); const listRef = useRef(null);
  const selected = services.find((s) => s.id === value) || null;

  // Domestic couriers grouped by company first, then everything that is not a domestic forward service.
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hit = (s) => !q || `${s.provider_name} ${s.name} ${s.aggregator || ''}`.toLowerCase().includes(q);
    const byCompany = new Map(); const other = [];
    for (const s of services) {
      if (!hit(s)) continue;
      if (kindOf(s)) { other.push(s); continue; }
      if (!byCompany.has(s.provider_name)) byCompany.set(s.provider_name, []);
      byCompany.get(s.provider_name).push(s);
    }
    const out = [...byCompany.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([title, items]) => ({ title, items }));
    if (other.length) out.push({ title: 'International, hyperlocal and reverse', items: other, muted: true });
    return out;
  }, [services, query]);
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const indexOf = useMemo(() => new Map(flat.map((s, n) => [s.id, n])), [flat]); // row number for keyboard navigation

  const place = () => {
    const r = triggerRef.current?.getBoundingClientRect(); if (!r) return;
    const width = Math.max(r.width, PANEL_W);
    const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
    const below = window.innerHeight - r.bottom - 12;
    const up = below < 260 && r.top > below;
    setPos({ left, width, top: up ? undefined : r.bottom + 6, bottom: up ? window.innerHeight - r.top + 6 : undefined, maxH: Math.min(PANEL_MAX_H, (up ? r.top : below) - 8) });
  };
  const openPanel = () => { place(); setQuery(''); setActive(Math.max(0, flat.findIndex((s) => s.id === value))); setOpen(true); };
  const close = (refocus) => { setOpen(false); if (refocus) triggerRef.current?.focus(); };
  const choose = (s) => { onChange(s.id); close(true); };

  // While open: close on an outside click, follow the trigger when the page or the table scrolls.
  useEffect(() => {
    if (!open) return undefined;
    const down = (e) => { if (!panelRef.current?.contains(e.target) && !triggerRef.current?.contains(e.target)) setOpen(false); };
    const move = () => place();
    document.addEventListener('mousedown', down);
    window.addEventListener('scroll', move, true); window.addEventListener('resize', move);
    return () => { document.removeEventListener('mousedown', down); window.removeEventListener('scroll', move, true); window.removeEventListener('resize', move); };
  }, [open]);
  // Keep the highlighted row in view.
  useEffect(() => { if (open) listRef.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' }); }, [open, active]);

  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(flat.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (flat[active]) choose(flat[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(true); }
  };

  return (
    <>
      <button ref={triggerRef} type="button" aria-haspopup="listbox" aria-expanded={open} title={selected ? `${selected.provider_name} · ${selected.name}${selected.aggregator ? ` · via ${label(selected.aggregator)}` : ''}` : undefined}
        onClick={() => (open ? close() : openPanel())}
        onKeyDown={(e) => { if (!open && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openPanel(); } }}
        style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0, height: 46, boxSizing: 'border-box', padding: '0 12px', borderRadius: 12, border: `1px solid ${open ? BLUE : 'var(--ops-border)'}`, boxShadow: open ? '0 0 0 3px rgba(56,119,252,.15)' : 'none', background: 'var(--ops-surface)', color: 'var(--ops-text)', cursor: 'pointer', textAlign: 'left', overflow: 'hidden' }}>
        <span style={{ flex: 1, minWidth: 0, display: 'grid', lineHeight: 1.25 }}>
          {selected ? <>
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--ops-heading)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{cleanName(selected)}</span>
            <span style={{ fontSize: 11, color: 'var(--ops-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selected.provider_name}{selected.aggregator ? ` · via ${label(selected.aggregator)}` : ''}</span>
          </> : <span style={{ fontSize: 13, color: 'var(--ops-muted)' }}>{placeholder}</span>}
        </span>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" style={{ flex: 'none', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }}><path d="M2 4.5 6 8l4-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && pos && createPortal(
        <div ref={panelRef} role="dialog" aria-label="Choose courier" onKeyDown={onKey}
          style={{ position: 'fixed', zIndex: 1000, left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxH, display: 'flex', flexDirection: 'column', background: 'var(--ops-surface, #fff)', border: '1px solid var(--ops-border)', borderRadius: 12, boxShadow: '0 12px 32px rgba(11,31,68,.18)', overflow: 'hidden' }}>
          <div style={{ padding: 10, borderBottom: '1px solid var(--ops-border)' }}>
            <input autoFocus value={query} placeholder="Search courier, company or aggregator…" aria-label="Search couriers"
              onChange={(e) => { setQuery(e.target.value); setActive(0); }}
              style={{ width: '100%', height: 36, boxSizing: 'border-box', border: '1px solid var(--ops-border)', borderRadius: 8, padding: '0 10px', fontSize: 13, background: 'var(--ops-surface)', color: 'var(--ops-text)', outline: 'none' }} />
            <div style={{ fontSize: 11, color: 'var(--ops-muted)', marginTop: 6 }}>{flat.length} courier service{flat.length === 1 ? '' : 's'}{query ? ' match' : ''}</div>
          </div>
          <div ref={listRef} role="listbox" style={{ overflowY: 'auto', padding: '4px 0' }}>
            {!flat.length && <div style={{ padding: '18px 14px', fontSize: 13, color: 'var(--ops-muted)' }}>No courier matches “{query}”.</div>}
            {groups.map((g) => (
              <div key={g.title}>
                <div style={{ position: 'sticky', top: 0, zIndex: 1, padding: '7px 14px 5px', fontSize: 10.5, fontWeight: 760, letterSpacing: '.06em', textTransform: 'uppercase', color: g.muted ? '#9B6500' : 'var(--ops-muted)', background: 'var(--ops-surface-2, #f6f8fc)' }}>{g.title} <span style={{ fontWeight: 600 }}>· {g.items.length}</span></div>
                {g.items.map((s) => {
                  const idx = indexOf.get(s.id); const on = s.id === value; const hot = idx === active; const kind = kindOf(s);
                  return (
                    <div key={s.id} data-i={idx} role="option" aria-selected={on} title={`${s.provider_name} · ${s.name}`}
                      onMouseEnter={() => setActive(idx)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(s)}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', cursor: 'pointer', background: hot ? 'rgba(56,119,252,.08)' : 'transparent', borderLeft: `3px solid ${on ? BLUE : 'transparent'}` }}>
                      <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: on ? 720 : 500, color: on ? BLUE : 'var(--ops-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.muted ? `${s.provider_name} · ${cleanName(s)}` : cleanName(s)}</span>
                      {kind && <Tag tone="amber">{kind}</Tag>}
                      {!kind && s.type && <Tag>{label(s.type)}</Tag>}
                      {s.aggregator && <Tag tone="blue">{label(s.aggregator)}</Tag>}
                      {s.bookable === false && <Tag tone="amber">Cannot book: no courier id</Tag>}
                      {on && <span aria-hidden="true" style={{ color: BLUE, fontWeight: 800 }}>✓</span>}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>, document.body)}
    </>
  );
}
