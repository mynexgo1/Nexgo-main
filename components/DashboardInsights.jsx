'use client';

import { useState } from 'react';
import * as T from '@/lib/theme';

const CARD = { background: 'var(--nx-surface)', border: `1px solid ${T.BORDER}`, borderRadius: 12 };
const show = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const parcels = (n) => `${(n ?? 0).toLocaleString('en-IN')} parcel${n === 1 ? '' : 's'}`;

const Tile = ({ label, value, note, color = T.TEXT, children }) => (
  <div style={{ border: `1px solid ${T.DIVIDER}`, borderRadius: 10, padding: '12px 14px', minWidth: 0 }}>
    <div style={{ fontSize: 11.5, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: T.TEXT_MUTED }}>{label}</div>
    <div style={{ marginTop: 6, fontSize: 22, fontWeight: 700, color, fontVariantNumeric: 'tabular-nums' }}>{value}</div>
    <div style={{ marginTop: 3, fontSize: 11.5, color: T.TEXT_MUTED }}>{note}</div>
    {children}
  </div>
);

const Section = ({ title, hint, right, children, phone }) => (
  <div style={{ ...CARD, marginTop: 20, overflow: 'hidden' }}>
    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', padding: phone ? '12px 14px' : '13px 18px', borderBottom: `1px solid ${T.DIVIDER}` }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 13, fontWeight: 700, letterSpacing: '.08em', textTransform: 'uppercase', color: T.SECTION_HEAD }}>{title}</div>
        <div style={{ fontSize: 12, color: T.TEXT_MUTED }}>{hint}</div>
      </div>
      {right}
    </div>
    <div style={{ padding: phone ? 10 : 14 }}>{children}</div>
  </div>
);

// Zone, courier, state, product, channel and day wise shipments: one stacked bar per row (length = parcels, colours = where they are now) with every count beside it. The header doubles as the legend.
const TOP_ROWS = 5; // as many as there are zones, so the box keeps its height from tab to tab
const RATE_NOTE = 'Delivery rate = delivered out of finished parcels (delivered + RTO + lost).';
const SHIPMENTS_BY = {
  zone: { one: 'Zone', many: 'zones', note: 'Best courier = highest delivery rate (delivered out of finished parcels), with at least 5 finished parcels in the zone.' },
  courier: { one: 'Courier', many: 'couriers', rows: 'courierShipments', note: `${RATE_NOTE} Best = highest delivery rate, with at least 5 finished parcels.` },
  state: { one: 'State', many: 'states', rows: 'stateShipments', note: `State = where the parcel is going. ${RATE_NOTE}` },
  product: { one: 'Product name', tab: 'Product', many: 'products', rows: 'productShipments', note: `A parcel with two products is counted in both rows. ${RATE_NOTE}` },
  channel: { one: 'Channel', many: 'channels', rows: 'channelShipments', label: (c) => CHANNEL_NAMES[c] || c, note: `Channel = where the order came from. ${RATE_NOTE}` },
  day: { one: 'Day', tab: 'Daily summary', many: 'days', rows: 'dailyShipments', label: (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' }), note: `Day = the day the shipments were booked. The other columns show where they are now. ${RATE_NOTE}` },
};
const CHANNEL_NAMES = { single: 'Single created', bulk_upload: 'Bulk upload', shopify: 'Shopify', amazon: 'Amazon', woocommerce: 'WooCommerce', opencart: 'OpenCart', magento: 'Magento' };
const ZONE_HINT = { 'Zone A': 'Within city', 'Zone B': 'Within state', 'Zone C': 'Metro to metro', 'Zone D': 'Rest of India', 'Zone E': 'North-East & J&K', 'No zone': 'Zone not saved' };
const ZONE_COLS = [['delivered', 'Delivered', '#14724F'], ['inTransit', 'In transit', '#3877fc'], ['ofd', 'OFD', '#37C7B9'], ['ndr', 'NDR', '#E0A100'], ['rto', 'RTO', '#B23A2B'], ['other', 'Other', '#A8A395']];

const Best = () => <span style={{ marginLeft: 8, padding: '2px 7px', borderRadius: 20, fontSize: 11, fontWeight: 700, color: T.GREEN, background: `${T.GREEN}17` }}>Best</span>;
const rateColor = (r) => (r === null || r === undefined ? T.TEXT_MUTED : r >= 90 ? T.GREEN : r >= 75 ? T.AMBER : T.RED);

/** One box, one table at a time: the seller picks how the same parcels are split. */
export function ShipmentTabs({ showCourier, ...rest }) {
  const kinds = Object.keys(SHIPMENTS_BY).filter((k) => k !== 'courier' || showCourier);
  const [picked, setPicked] = useState('zone');
  const kind = kinds.includes(picked) ? picked : 'zone';
  const tabs = (
    <div role="tablist" aria-label="Shipments by" style={{ display: 'flex', gap: 4, maxWidth: '100%', overflowX: 'auto', padding: 3, borderRadius: 10, background: T.SURFACE_SOFT, border: `1px solid ${T.BORDER}` }}>
      {kinds.map((k) => <button key={k} role="tab" aria-selected={k === kind} type="button" onClick={() => setPicked(k)} style={{ font: 'inherit', flex: 'none', padding: '6px 14px', border: 0, borderRadius: 7, cursor: 'pointer', fontSize: 12.5, fontWeight: 650, whiteSpace: 'nowrap', background: k === kind ? T.ACCENT : 'transparent', color: k === kind ? '#fff' : T.TEXT_SECONDARY }}>{SHIPMENTS_BY[k].tab || SHIPMENTS_BY[k].one}</button>)}
    </div>
  );
  return <ShipmentsBy key={kind} kind={kind} tabs={tabs} {...rest} />;
}

function ShipmentsBy({ kind, tabs, live, rangeLabel, phone }) {
  const isZone = kind === 'zone'; // every other view shares one simpler table: no opening, delivery rate as the last column
  const text = SHIPMENTS_BY[kind];
  // Both views share one row shape: `zone` is the row's name. Only a zone opens (to its couriers).
  const everyRow = isZone ? live?.zoneShipments || [] : (live?.[text.rows] || []).map((c) => ({ ...c, zone: text.label ? text.label(c.name) : c.name }));
  const [showAll, setShowAll] = useState(false);
  const zones = !isZone && !showAll ? everyRow.slice(0, TOP_ROWS) : everyRow;
  const [hover, setHover] = useState(null);
  const [open, setOpen] = useState(null);
  const num = (v) => (v ?? 0).toLocaleString('en-IN');
  const share = (v, of) => (of ? `${Math.round((v / of) * 100)}%` : '');
  const days = (v) => (v === null || v === undefined ? '—' : `${v} days`);
  const max = Math.max(1, ...everyRow.map((z) => z.total));
  // Used by the hidden total row below: const all = (kind === 'product' ? live?.zoneShipments || [] : everyRow).reduce((a, z) => { for (const k of ['total', ...ZONE_COLS.map((c) => c[0])]) a[k] = (a[k] || 0) + z[k]; return a; }, {});
  const grid = { display: 'grid', gridTemplateColumns: !isZone ? '188px minmax(90px,1fr) 52px 70px 68px 44px 44px 44px 50px 66px 60px 84px' : '138px minmax(90px,1fr) 52px 70px 68px 44px 44px 44px 50px 66px 60px 132px', gap: 10 };
  const cell = { textAlign: 'right', fontSize: 13, lineHeight: 1.3, fontVariantNumeric: 'tabular-nums', color: T.TEXT };
  const small = { display: 'block', fontSize: 11.5, fontWeight: 500, color: T.TEXT_MUTED };
  const Key = ([key, label, color]) => <span key={key} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4, whiteSpace: 'nowrap' }}><span aria-hidden style={{ width: 8, height: 8, borderRadius: 2, background: color }} />{label}</span>;
  const bar = (z) => (
    <div style={{ position: 'relative' }} onMouseLeave={() => setHover(null)}>
      <div style={{ display: 'flex', gap: 2, height: 16, width: `${(z.total / max) * 100}%`, minWidth: z.total ? 6 : 0 }}>
        {ZONE_COLS.map(([key, label, color]) => (z[key] ? <div key={key} onMouseEnter={() => setHover({ zone: z.zone, label, value: z[key], pct: share(z[key], z.total) })} style={{ flex: `${z[key]} 1 0`, minWidth: 2, background: color, borderRadius: 2 }} /> : null))}
      </div>
      {!z.total && <div style={{ fontSize: 12, color: T.TEXT_MUTED }}>No shipments</div>}
      {hover?.zone === z.zone && <div role="status" style={{ position: 'absolute', left: 0, bottom: 22, zIndex: 5, pointerEvents: 'none', whiteSpace: 'nowrap', background: '#171613', color: '#fff', borderRadius: 8, padding: '6px 10px', fontSize: 12 }}>{z.zone} · {hover.label}: <b>{num(hover.value)}</b> ({hover.pct})</div>}
    </div>
  );
  const name = (z) => <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>{isZone && <span aria-hidden style={{ fontSize: 11, width: 9, color: T.TEXT_MUTED, transform: open === z.zone ? 'rotate(90deg)' : 'none', visibility: z.couriers?.length ? 'visible' : 'hidden' }}>▸</span>}<span style={{ minWidth: 0 }}><span title={z.zone} style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere', fontSize: 13, lineHeight: 1.35, fontWeight: 700, color: T.TEXT }}>{z.zone}{z.best && <Best />}</span>{isZone && <span style={small}>{ZONE_HINT[z.zone]}</span>}</span></div>;
  const best = (z) => (z.bestCourier ? <><b style={{ fontWeight: 650 }}>{z.bestCourier.name}</b><span style={{ ...small, color: T.GREEN, fontWeight: 650 }}>{z.bestCourier.deliveryRate}% delivered</span></> : <span style={{ color: T.TEXT_MUTED, fontSize: 12 }}>{z.total ? 'Too few parcels' : '—'}</span>);
  const toggle = (z) => (!isZone ? {} : { role: 'button', tabIndex: 0, 'aria-expanded': open === z.zone, onClick: () => setOpen(open === z.zone ? null : z.zone), onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(open === z.zone ? null : z.zone); } } });
  return (
    <Section phone={phone} title="Shipments by" right={tabs} hint={`${rangeLabel.toLowerCase()}${!isZone ? '' : ' · click a zone to see its couriers'}`}>
      {!zones.length && <div style={{ padding: '10px 4px', fontSize: 12.5, color: T.TEXT_MUTED }}>No shipments in this period.</div>}
      {phone ? (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 12px', fontSize: 11.5, color: T.TEXT_SECONDARY, padding: '2px 2px 10px' }}>{ZONE_COLS.map(Key)}</div>
          {zones.map((z) => (
            <div key={z.zone} style={{ padding: '10px 2px', borderTop: `1px solid ${T.DIVIDER}` }}>
              <div {...toggle(z)} style={{ cursor: !isZone ? 'default' : 'pointer' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>{name(z)}<div style={{ fontSize: 16, fontWeight: 700, color: T.TEXT }}>{num(z.total)}</div></div>
                <div style={{ margin: '8px 0' }}>{bar(z)}</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', gap: '4px 10px', fontSize: 12, color: T.TEXT_MUTED }}>{ZONE_COLS.map(([key, label]) => <div key={key} style={{ display: 'flex', justifyContent: 'space-between' }}><span>{label}</span><b style={{ color: T.TEXT }}>{num(z[key])}</b></div>)}</div>
                <div style={{ marginTop: 8, fontSize: 12, color: T.TEXT_SECONDARY }}>Avg. {days(z.avgDays)} · on time {show(z.onTimePct)}{!isZone ? ` · delivery rate ${show(z.deliveryRate)}` : z.bestCourier ? ` · best: ${z.bestCourier.name} (${z.bestCourier.deliveryRate}%)` : ''}</div>
              </div>
              {open === z.zone && z.couriers.map((c) => <div key={c.name} style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, background: T.SURFACE_SOFT, fontSize: 12, color: T.TEXT_SECONDARY }}><b style={{ color: T.TEXT }}>{c.name}</b> · {num(c.total)} parcels<br />{show(c.deliveryRate)} delivered · {num(c.rto)} RTO · {num(c.ndr)} NDR · avg. {days(c.avgDays)}</div>)}
            </div>
          ))}
        </>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <div style={{ minWidth: 940, padding: '0 4px' }}>
            <div style={{ ...grid, alignItems: 'end', padding: '2px 0 10px', fontSize: 12, fontWeight: 700, color: T.TEXT_SECONDARY }}><span style={{ paddingLeft: !isZone ? 0 : 17 }}>{text.one}</span><span /><span style={{ textAlign: 'right' }}>Total</span>{ZONE_COLS.map(Key)}<span style={{ textAlign: 'right' }}>Avg. days</span><span style={{ textAlign: 'right' }}>On time</span>{!isZone ? <span style={{ textAlign: 'right' }}>Delivery rate</span> : <span style={{ paddingLeft: 8 }}>Best courier</span>}</div>
            {zones.map((z) => (
              <div key={z.zone} style={{ borderTop: `1px solid ${T.DIVIDER}` }}>
                <div {...toggle(z)} style={{ ...grid, alignItems: 'center', padding: !isZone ? '12px 0' : '9px 0', cursor: !isZone ? 'default' : 'pointer' }}>
                  {name(z)}{bar(z)}
                  <div style={{ ...cell, fontWeight: 700, fontSize: 15 }}>{num(z.total)}</div>
                  {ZONE_COLS.map(([key]) => <div key={key} style={cell}>{num(z[key])}<span style={small}>{share(z[key], z.total) || '—'}</span></div>)}
                  <div style={cell}>{z.avgDays ?? '—'}</div>
                  <div style={{ ...cell, fontWeight: 650 }}>{show(z.onTimePct)}</div>
                  {!isZone ? <div style={{ ...cell, fontSize: 15, fontWeight: 700, color: rateColor(z.deliveryRate) }}>{show(z.deliveryRate)}</div> : <div style={{ fontSize: 12.5, lineHeight: 1.3, color: T.TEXT, paddingLeft: 8 }}>{best(z)}</div>}
                </div>
                {open === z.zone && (
                  <div style={{ margin: '0 0 12px 17px', border: `1px solid ${T.BORDER}`, borderRadius: 10, background: T.SURFACE_SOFT, overflow: 'hidden' }}>
                    <div style={{ padding: '9px 14px', fontSize: 12.5, fontWeight: 700, color: T.TEXT, borderBottom: `1px solid ${T.DIVIDER}` }}>Couriers in {z.zone}</div>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, color: T.TEXT, fontVariantNumeric: 'tabular-nums' }}>
                      <thead><tr>{['Courier', 'Total', ...ZONE_COLS.map((c) => c[1]), 'Delivery rate', 'Avg. days'].map((h, i) => <th key={h} style={{ padding: '7px 14px', textAlign: i ? 'right' : 'left', fontSize: 11.5, fontWeight: 650, color: T.TEXT_MUTED }}>{h}</th>)}</tr></thead>
                      <tbody>{z.couriers.map((c) => (
                        <tr key={c.name} style={{ borderTop: `1px solid ${T.DIVIDER}` }}>
                          <td style={{ padding: '8px 14px', fontWeight: 650 }}>{c.name}{z.bestCourier?.name === c.name && <Best />}</td>
                          {['total', ...ZONE_COLS.map((x) => x[0])].map((k) => <td key={k} style={{ padding: '8px 14px', textAlign: 'right', fontWeight: k === 'total' ? 700 : 500 }}>{num(c[k])}</td>)}
                          <td style={{ padding: '8px 14px', textAlign: 'right', fontWeight: 650 }}>{show(c.deliveryRate)}</td>
                          <td style={{ padding: '8px 14px', textAlign: 'right' }}>{c.avgDays ?? '—'}</td>
                        </tr>
                      ))}</tbody>
                    </table>
                  </div>
                )}
              </div>
            ))}
            {/* The "All zones / All products" total row is hidden for now; kept here on purpose.
            <div style={{ ...grid, alignItems: 'center', padding: '10px 0 2px', borderTop: `2px solid ${T.DIVIDER}` }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: T.TEXT, paddingLeft: !isZone ? 0 : 17 }}>All {text.many}</div><span />
              <div style={{ ...cell, fontWeight: 700, fontSize: 15 }}>{num(all.total)}</div>
              {ZONE_COLS.map(([key]) => <div key={key} style={{ ...cell, fontWeight: 700 }}>{num(all[key])}<span style={small}>{share(all[key], all.total) || '—'}</span></div>)}
              <div style={{ ...cell, fontWeight: 700 }}>{live?.metrics?.avgDeliveryDays ?? '—'}</div>
              <div style={{ ...cell, fontWeight: 700 }}>{show(live?.deliveryQuality?.withinPromisedDatePct)}</div>{!isZone ? <div style={{ ...cell, fontSize: 15, fontWeight: 700 }}>{show(live?.metrics?.deliveryRate)}</div> : <span />}
            </div> */}
          </div>
        </div>
      )}
      {!isZone && everyRow.length > TOP_ROWS && <button type="button" onClick={() => setShowAll(!showAll)} style={{ font: 'inherit', marginTop: 10, padding: '4px', border: 0, background: 'none', cursor: 'pointer', fontSize: 12.5, fontWeight: 650, color: T.ACCENT }}>{showAll ? `Show fewer ${text.many}` : `Show all ${everyRow.length} ${text.many}`}</button>}
      <div style={{ marginTop: 10, padding: '0 4px', fontSize: 11.5, lineHeight: 1.5, color: T.TEXT_MUTED }}>Other = waiting for pickup, or lost. Cancelled shipments are not counted. On time = delivered by the promised date. {text.note}</div>
    </Section>
  );
}

const Head = ({ children }) => <div style={{ margin: '2px 0 8px', fontSize: 12, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: T.TEXT_MUTED }}>{children}</div>;

// Pickup speed and on-time delivery in one section. Orders, delivered and RTO figures live on the number cards only.
export default function DashboardInsights({ live, phone }) {
  if (!live) return null;
  const ps = live.pickupSpeed; const dq = live.deliveryQuality;
  const cols = (n) => ({ display: 'grid', gridTemplateColumns: phone ? 'repeat(2,minmax(0,1fr))' : `repeat(${n},minmax(0,1fr))`, gap: 10 });
  return (
    <Section phone={phone} title="Pickup and delivery speed" hint="parcels booked in the chosen dates">
      <div style={{ display: 'grid', gridTemplateColumns: phone ? '1fr' : '3fr 2fr', gap: 18 }}>
        <div>
          <Head>Collected by the courier</Head>
          <div style={cols(3)}>
            <Tile label="Within 24 hours" value={show(ps?.within24hPct)} note={parcels(ps?.within24h)} color={T.GREEN} />
            <Tile label="24 to 48 hours" value={show(ps?.between24and48hPct)} note={parcels(ps?.between24and48h)} color={T.AMBER} />
            <Tile label="Beyond 48 hours" value={show(ps?.beyond48hPct)} note={parcels(ps?.beyond48h)} color={T.RED} />
          </div>
        </div>
        <div>
          <Head>Delivered</Head>
          <div style={cols(2)}>
            <Tile label="First attempt" value={show(dq?.firstAttemptPct)} note="delivered with no NDR" color={T.GREEN} />
            <Tile label="By promised date" value={show(dq?.withinPromisedDatePct)} note="the date shown at booking" color={T.ACCENT} />
          </div>
        </div>
      </div>
    </Section>
  );
}

// ============================================================================================================
// OLD DASHBOARD CODE, kept as comments on purpose (30 Dec 2026). It is not used. Do not delete it.
// It is the code this file had before the new dashboard. To bring a part back, remove the "// " in front of it
// and put it in place of the new part.
// ============================================================================================================
//
// ---- OLD: change against the period before ----
// const day = (iso) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '');
//
// // Change against the previous period of the same length. Nothing to compare with = no arrow, never a made-up percentage.
// function Delta({ now, before, worseWhenUp }) {
//   if (!before) return <span style={{ color: T.TEXT_MUTED, fontSize: 11.5 }}>{now ? 'Nothing before to compare' : 'No data in either period'}</span>;
//   const change = Math.round(((now - before) / before) * 100);
//   if (change === 0) return <span style={{ color: T.TEXT_MUTED, fontSize: 11.5 }}>Same as before ({before.toLocaleString('en-IN')})</span>;
//   const bad = worseWhenUp ? change > 0 : change < 0;
//   return <span style={{ color: bad ? T.RED : T.GREEN, fontSize: 11.5, fontWeight: 650 }}>{change > 0 ? '▲' : '▼'} {Math.abs(change)}% <span style={{ color: T.TEXT_MUTED, fontWeight: 500 }}>vs {before.toLocaleString('en-IN')} before</span></span>;
// }
//
// ---- OLD: This period vs the one before, Pickup speed, Delivery performance, On time by zone ----
// // Pickup speed, delivery quality, promised-date adherence per zone and the previous-period comparison, from the same window as every other card.
// export default function DashboardInsights({ live, rangeLabel, phone }) {
//   const [compare, setCompare] = useState(true);
//   if (!live) return null;
//   const m = live.metrics || {}; const pipe = live.pipeline || {}; const prev = live.previous;
//   const ps = live.pickupSpeed; const dq = live.deliveryQuality; const zones = live.zoneSla || [];
//   const cols = (n) => ({ display: 'grid', gridTemplateColumns: phone ? 'repeat(2,minmax(0,1fr))' : `repeat(${n},minmax(0,1fr))`, gap: 10 });
//   return (
//     <>
//       <Section
//         phone={phone}
//         title="This period vs the one before"
//         hint={prev ? `${rangeLabel.toLowerCase()} compared with ${day(prev.from)} to ${day(prev.to)}` : ''}
//         right={<label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: T.TEXT_SECONDARY, cursor: 'pointer' }}><input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} /> Compare</label>}
//       >
//         <div style={cols(4)}>
//           <Tile label="Orders" value={(m.orderVolume ?? 0).toLocaleString('en-IN')} note="placed, not cancelled">{compare && prev && <Delta now={m.orderVolume ?? 0} before={prev.orderVolume} />}</Tile>
//           <Tile label="Shipped" value={(m.shipped ?? 0).toLocaleString('en-IN')} note="booked with a courier">{compare && prev && <Delta now={m.shipped ?? 0} before={prev.shipped} />}</Tile>
//           <Tile label="Delivered" value={(pipe.delivered ?? 0).toLocaleString('en-IN')} note={`delivery rate ${show(m.deliveryRate)}`}>{compare && prev && <Delta now={pipe.delivered ?? 0} before={prev.delivered} />}</Tile>
//           <Tile label="Returned (RTO)" value={(pipe.rto ?? 0).toLocaleString('en-IN')} note={`RTO rate ${show(m.rtoRate)}`}>{compare && prev && <Delta now={pipe.rto ?? 0} before={prev.rto} worseWhenUp />}</Tile>
//         </div>
//       </Section>
//
//       <Section phone={phone} title="Pickup speed" hint="how long the courier took to collect parcels booked in this period">
//         <div style={cols(4)}>
//           <Tile label="Within 24 hours" value={show(ps?.within24hPct)} note={parcels(ps?.within24h)} color={T.GREEN} />
//           <Tile label="24 to 48 hours" value={show(ps?.between24and48hPct)} note={parcels(ps?.between24and48h)} color={T.AMBER} />
//           <Tile label="Beyond 48 hours" value={show(ps?.beyond48hPct)} note={parcels(ps?.beyond48h)} color={T.RED} />
//           <Tile label="Booked" value={(ps?.booked ?? 0).toLocaleString('en-IN')} note="parcels not yet collected are in none of the three" />
//         </div>
//       </Section>
//
//       <Section phone={phone} title="Delivery performance" hint="delivered parcels booked in this period">
//         <div style={cols(3)}>
//           <Tile label="Delivered" value={(dq?.delivered ?? 0).toLocaleString('en-IN')} note="parcels" />
//           <Tile label="First attempt delivery" value={show(dq?.firstAttemptPct)} note="delivered with no NDR" color={T.GREEN} />
//           <Tile label="Delivered by promised date" value={show(dq?.withinPromisedDatePct)} note="by the delivery date shown when you booked" color={T.ACCENT} />
//         </div>
//         <div style={{ marginTop: 12, fontSize: 12, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: T.TEXT_MUTED }}>On time by zone</div>
//         <div style={{ ...cols(5), marginTop: 8 }}>
//           {zones.map((z) => <Tile key={z.zone} label={z.zone} value={show(z.withinPromisedDatePct)} note={`${z.delivered.toLocaleString('en-IN')} delivered`} />)}
//         </div>
//       </Section>
//     </>
//   );
// }
