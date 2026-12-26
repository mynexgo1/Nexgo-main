'use client';
import FitTable from './FitTable';

import { askConfirm } from '@/lib/dialog';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { adminApi, apiFetch, ApiError } from '@/lib/api';
import { useAppState } from '@/lib/AppStateContext';
import CourierPicker from '@/components/CourierPicker';
import { ZONES, toPaise, kgToG, slabsFromRates, blankSlab, nextSlabStartKg, validateSlabs, buildRatePayload } from '@/lib/rateConfig';

const CARD = { background: 'var(--ops-surface)', border: '1px solid var(--ops-border)', borderRadius: 12, boxShadow: 'var(--ops-shadow)' };
const FIELD = { height: 34, boxSizing: 'border-box', border: '1px solid var(--ops-border)', borderRadius: 8, padding: '0 9px', background: 'var(--ops-surface)', color: 'var(--ops-text)', fontSize: 13, width: '100%' };
const TH = { padding: '8px 10px', textAlign: 'center', fontSize: 11, fontWeight: 760, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--ops-muted)', background: 'var(--ops-surface-2, #f6f8fc)' };
const COURIER_COL = 220; // fixed: a long courier name must never widen the column or the configuration card
const dateOnly = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');
const errText = (e, fallback) => (e instanceof ApiError ? e.message : fallback);

const PRICE_COLS = [['fwdBase', 'Forward base'], ['fwdAdd', 'Forward additional'], ['rtoBase', 'RTO base'], ['rtoAdd', 'RTO additional']];
const grams = (g) => (g >= 1000 ? `${g / 1000} kg` : `${g} g`);
const money = (paise) => (paise === null || paise === undefined ? '—' : `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const courierWeightG = (serviceName, fallbackG) => {
  const match = String(serviceName || '').match(/(?:^|[^0-9])(\d+(?:\.\d+)?)\s*(kg|g(?:ms?|ram(?:s)?))?\b/i);
  if (!match) return fallbackG;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return fallbackG;
  const unit = String(match[2] || '').toLowerCase();
  return unit.startsWith('kg') ? Math.round(amount * 1000) : Math.round(amount);
};

function Btn({ children, onClick, primary, disabled, danger }) {
  return <button type="button" disabled={disabled} onClick={onClick} style={{ minHeight: 34, padding: '0 13px', borderRadius: 8, border: primary ? '1px solid var(--ac, #3877fc)' : '1px solid var(--ops-border)', background: primary ? 'var(--ac, #3877fc)' : 'var(--ops-surface)', color: primary ? '#fff' : danger ? '#B23A2B' : 'var(--ops-heading)', fontSize: 12.5, fontWeight: 720, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.55 : 1, whiteSpace: 'nowrap' }}>{children}</button>;
}
const Label = ({ children }) => <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--ops-muted)', minWidth: 0 }}>{children}</label>;

const BRAND = { Delhivery: '#C8102E', 'Blue Dart': '#0057B8', XpressBees: '#F58220', 'Ecom Express': '#D2232A', DTDC: '#1B3A8A', 'Ekart Logistics': '#2874F0', 'India Post': '#D22030', 'Shree Maruti': '#E11D48', Lorrigo: '#6C63FF', Shiprocket: '#0084FF' };

const ZONE_INFO = [['within_city', 'Zone A', 'Within City'], ['within_state', 'Zone B', 'Within State'], ['metro_to_metro', 'Zone C', 'Metro to Metro'], ['rest_of_india', 'Zone D', 'Rest of India'], ['ne_jk', 'Zone E', 'North-East & J&K']];

const HEAD = { padding: '8px 6px', textAlign: 'center', fontSize: 12.5, fontWeight: 750, color: '#0b1f44', background: '#f6f8fc', borderLeft: '1px solid var(--ops-border)' };

const ZONE_SUBHEAD = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginTop: 8, textAlign: 'left', fontSize: 9.5, lineHeight: 1.55, fontWeight: 500, color: '#526274' };

const CELL = { padding: '12px 10px', borderTop: '1px solid var(--ops-border)', verticalAlign: 'middle', borderLeft: '1px solid var(--ops-border)' };

const courierMode = (service) => (/air|express/i.test(service?.type || '') ? 'Air' : 'Surface');

function ZoneCell({ rate, cod }) {
  if (!rate) return <td style={{ ...CELL, color: 'var(--ops-muted)', textAlign: 'center' }}>—</td>;
  const sameRto = Number(rate.rtoBasePaise) === Number(rate.basePaise) && Number(rate.rtoAdditionalPaise) === Number(rate.additionalPaise);
  const row = (a, b, strong) => (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, fontVariantNumeric: 'tabular-nums', fontWeight: strong ? 700 : 500, color: strong ? '#0b1f44' : '#526274' }}>
      <span>{a}</span><span>{b}</span>
    </div>
  );
  return (
    <td style={CELL}>
      <div style={{ display: 'grid', gap: 3, fontSize: 12.5, minWidth: 116 }}>
        {row(money(rate.basePaise), money(rate.rtoBasePaise), true)}
        {row(money(rate.additionalPaise), money(rate.rtoAdditionalPaise))}
        {row(cod ? money(rate.codFeePaise) : '—', cod ? `${(rate.codPercentBps / 100).toFixed(rate.codPercentBps % 100 ? 1 : 0)}%` : '—')}
        {sameRto && <span style={{ justifySelf: 'start', marginTop: 2, padding: '1px 8px', borderRadius: 99, background: '#E3F4EC', color: '#14724F', fontSize: 10.5, fontWeight: 750 }}>Same RTO</span>}
      </div>
    </td>
  );
}


function ViewMode({ sellerId }) {
  const router = useRouter();
  const [setup, setSetup] = useState(null);
  const [viewData, setViewData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    apiFetch(`/v1/admin/sellers/${sellerId}/rate-setup`)
      .then((x) => {
        if (!live) return;
        setSetup(x);
        const svcById = new Map(x.services.map((s) => [s.id, s]));
        const servicesMap = new Map();
        for (const r of x.rates) {
          const svc = svcById.get(r.service_id);
          if (!svc) continue;
          const key = `${svc.provider_name}|${svc.name}`;
          if (!servicesMap.has(key)) {
            servicesMap.set(key, {
              providerName: svc.provider_name,
              serviceName: svc.name,
              serviceType: svc.type,
              codEnabled: !!svc.cod_enabled,
              aggregator: svc.aggregator || null,
              weightBands: new Map(),
            });
          }
          const service = servicesMap.get(key);
          if (!service.weightBands.has(r.min_weight_g)) {
            service.weightBands.set(r.min_weight_g, {
              fromWeightG: r.min_weight_g,
              baseWeightG: r.base_weight_g,
              additionalWeightG: r.additional_weight_g,
              codFeePaise: r.cod_fee_paise,
              codPercentBps: r.cod_percent_bps || 0,
              zones: {},
            });
          }
          service.weightBands.get(r.min_weight_g).zones[r.zone_code] = {
            basePaise: r.base_price_paise,
            additionalPaise: r.additional_price_paise,
            rtoBasePaise: r.rto_base_price_paise ?? r.base_price_paise,
            rtoAdditionalPaise: r.rto_additional_price_paise ?? r.additional_price_paise,
          };
        }
        for (const service of servicesMap.values()) {
          for (const band of service.weightBands.values()) {
            const national = band.zones.national;
            if (national) {
              for (const [zoneCode] of ZONE_INFO) {
                if (!band.zones[zoneCode]) band.zones[zoneCode] = national;
              }
            }
          }
        }
        setViewData({ card: x.card, services: [...servicesMap.values()] });
      })
      .catch((e) => { if (live) setError(e); });
    return () => { live = false; };
  }, [sellerId]);

  if (error) return <div style={{ padding: '28px' }}><div style={{ ...CARD, padding: 28, color: 'var(--ops-muted)', fontSize: 13.5 }}>{error instanceof ApiError && error.status === 401 ? 'Sign in as a platform administrator.' : error instanceof ApiError && error.status === 404 ? 'This seller was not found.' : 'The rate card could not be loaded.'}</div></div>;
  if (!setup) return <div style={{ padding: '28px' }}><div style={{ ...CARD, padding: 28, color: 'var(--ops-muted)' }}>Loading rate card…</div></div>;
  if (!viewData) return <div style={{ padding: '28px' }}><div style={{ ...CARD, padding: 28, color: 'var(--ops-muted)' }}>Loading rate card…</div></div>;

  const { card, services } = viewData;
  const allRows = [];
  for (const service of services) {
    let isFirst = true;
    for (const band of service.weightBands.values()) {
      allRows.push({ service, band, isFirst });
      isFirst = false;
    }
  }

  return (
    <div style={{ padding: '18px 28px 48px' }}>
      <div style={{ ...CARD, padding: 16, marginBottom: 14, display: 'flex', gap: 12, justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
        <div>
          <b style={{ fontSize: 16, color: 'var(--ops-heading)' }}>{setup.seller.legal_name}</b>
          <span style={{ marginLeft: 8, fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontWeight: 700, fontSize: 12.5 }}>{setup.seller.nexgo_code}</span>
          <div style={{ color: 'var(--ops-muted)', fontSize: 12.5, marginTop: 3 }}>{card ? `Active rate card: ${card.name || 'Seller rate card'}  ( Since ${dateOnly(card.effective_from)})` : 'No active rate card'}</div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" style={{ minHeight: 34, padding: '0 13px', borderRadius: 8, border: '1px solid var(--ops-border)', background: 'var(--ops-surface)', color: 'var(--ops-heading)', fontWeight: 720, fontSize: 12.5, cursor: 'pointer' }} onClick={() => router.push('/admin/rate-cards')}>All rate cards</button>
          <button type="button" style={{ minHeight: 34, padding: '0 13px', borderRadius: 8, border: '1px solid var(--ac, #3877fc)', background: 'var(--ac, #3877fc)', color: '#fff', fontWeight: 720, fontSize: 12.5, cursor: 'pointer' }} onClick={() => router.push(`/admin/rate-cards/${sellerId}/assign`)}>Assign courier &amp; rates</button>
        </div>
      </div>

      {!card ? (
        <div style={{ ...CARD, padding: 28, color: 'var(--ops-muted)' }}>No rates are assigned to this seller yet. Use <b>Assign courier & rates</b> to set them.</div>
      ) : allRows.length === 0 ? (
        <div style={{ ...CARD, padding: 28, color: 'var(--ops-muted)' }}>No rates are assigned to this seller yet. Use <b>Assign courier & rates</b> to set them.</div>
      ) : (
        <div style={{ ...CARD, overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <FitTable style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>
                <th style={{ ...HEAD, borderLeft: 0, minWidth: 132 }} aria-label="Courier" />
                <th style={{ ...HEAD, width: 70, verticalAlign: 'middle' }}>Mode</th>
                {ZONE_INFO.map(([code, label, name]) => (
                  <th key={code} style={{ ...HEAD, minWidth: 130, verticalAlign: 'top' }}>
                    <span style={{ display: 'block', fontWeight: 750 }}>{label}</span>
                    <small style={{ display: 'block', marginTop: 2, fontSize: 10, lineHeight: 1.3, fontWeight: 500, color: '#526274' }}>({name})</small>
                    <div style={ZONE_SUBHEAD}>
                      <span>Forward<br />Add. forward<br />COD charges</span>
                      <span>RTO<br />Add. RTO<br />COD %</span>
                    </div>
                  </th>
                ))}
              </tr></thead>
              <tbody>
                {allRows.map(({ service, band, isFirst }) => (
                  <tr key={`${service.providerName}|${service.serviceName}|${band.fromWeightG}`}>
                    <td style={{ ...CELL, borderLeft: 0 }}>
                      {isFirst && <>
                        {(() => {
                          const duplicateName = new RegExp(`^${service.providerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'i');
                          const displayName = service.serviceName.replace(duplicateName, '').trim();
                          const fullName = displayName && displayName !== service.providerName
                            ? `${service.providerName} ${displayName}`
                            : service.providerName;
                          return <b style={{ color: BRAND[service.providerName] || '#0b1f44', fontSize: 13.5, whiteSpace: 'nowrap' }}>{fullName}</b>;
                        })()}
                        {service.aggregator && <small style={{ display: 'block', color: 'var(--ops-muted)', marginTop: 2 }}>via {service.aggregator}</small>}
                      </>}
                      {(() => {
                        const courierBaseWeightG = courierWeightG(service.serviceName, band.baseWeightG);
                        const nameMatch = String(service.serviceName || '').match(/(?:^|[^0-9])(\d+(?:\.\d+)?)\s*(kg|g(?:ms?|ram(?:s)?))?\b/i);
                        const courierAdditionalWeightG = nameMatch ? courierBaseWeightG : band.additionalWeightG;
                        return (
                          <small style={{ display: 'block', color: 'var(--ops-muted)', marginTop: 6, lineHeight: 1.5 }}>
                            From {grams(band.fromWeightG)} · base weight <b style={{ color: 'var(--ops-text)' }}>{grams(courierBaseWeightG)}</b> · additional weight <b style={{ color: 'var(--ops-text)' }}>{grams(courierAdditionalWeightG)}</b>
                          </small>
                        );
                      })()}
                    </td>
                    <td style={{ ...CELL, textAlign: 'center', fontSize: 12, fontWeight: 650, color: '#526274' }}><span aria-hidden="true" style={{ display: 'block', fontSize: 18 }}>{/air|express/i.test(service.serviceType) ? '✈' : '🚚'}</span>{service.serviceType === 'air' ? 'Air' : 'Surface'}</td>
                    {ZONE_INFO.map(([code]) => <ZoneCell key={code} rate={band.zones[code] ? { ...band.zones[code], codFeePaise: band.codFeePaise, codPercentBps: band.codPercentBps } : null} cod={service.codEnabled} />)}
                  </tr>
                ))}
              </tbody>
            </FitTable>
          </div>
        </div>
      )}
      {card && <p style={{ marginTop: 12, color: '#666', fontSize: 12 }}>Reference only. A parcel is priced using the billed weight, the matching weight slab, zone, COD charge and 18% GST. Billed weight is the higher of dead weight and volumetric weight (L × B × H ÷ 5000).</p>}
    </div>
  );
}


export default function AdminRateAssign({ sellerId, mode, mobile }) {
  const router = useRouter();
  const { showToast } = useAppState();
  const assign = mode === 'assign';
  const [setup, setSetup] = useState(null); const [error, setError] = useState(null);
  const [slabs, setSlabs] = useState([]);
  const [modeBy, setModeBy] = useState({}); // per configuration: Air or Surface narrows the courier list
  const [offered, setOffered] = useState({}); // serviceId -> { on, cod }
  const [cardName, setCardName] = useState('');
  const [busy, setBusy] = useState(false); const [saveProblem, setSaveProblem] = useState('');
  const [copyFrom, setCopyFrom] = useState(''); const [cards, setCards] = useState([]);
  const [fetching, setFetching] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const x = await apiFetch(`/v1/admin/sellers/${sellerId}/rate-setup`);
      setSetup(x);
      const loaded = slabsFromRates(x.rates);
      setSlabs(loaded);
      const withRates = new Set(loaded.map((s) => s.serviceId));
      setOffered(Object.fromEntries(x.services.map((s) => [s.id, { on: s.access_state === 'enabled' || withRates.has(s.id), cod: !!s.cod_enabled }])));
      setCardName(x.card?.name || `Rates for ${x.seller.legal_name}`);
    } catch (e) { setError(e); }
  }, [sellerId]);
  useEffect(() => { load(); }, [load]); // eslint-disable-line react-hooks/set-state-in-effect -- async fetch; state is set after the await
  // Fetch couriers: asks every connected aggregator (Shiprocket, Lorrigo, ...) which courier services it offers and adds the missing ones
  // (POST /v1/admin/aggregators/:id/import-couriers, same as Admin > Integrations). Only the courier list is refreshed afterwards, so the
  // configurations being edited here are kept.
  const fetchCouriers = async () => {
    setFetching(true);
    const notes = [];
    try {
      const list = (await adminApi.aggregators()).items ?? [];
      const usable = list.filter((a) => a.configured && a.capabilities?.listServices);
      if (!usable.length) { showToast('No courier aggregator is connected. Add its keys on Admin > Integrations first.'); return; }
      for (const a of usable) {
        try {
          const r = await apiFetch(`/v1/admin/aggregators/${a.id}/import-couriers`, { method: 'POST', body: {} });
          notes.push(`${a.label}: ${r.offered} offered, ${r.newServices} new${r.switchedOff?.length ? `, ${r.switchedOff.length} switched off` : ''}`);
        } catch (e) { notes.push(`${a.label}: ${e instanceof ApiError ? e.message : 'could not be read'}`); }
      }
      const x = await apiFetch(`/v1/admin/sellers/${sellerId}/rate-setup`);
      setSetup((old) => (old ? { ...old, services: x.services } : x));
      setOffered((old) => ({ ...Object.fromEntries(x.services.map((sv) => [sv.id, { on: sv.access_state === 'enabled', cod: !!sv.cod_enabled }])), ...old }));
      showToast(`Couriers refreshed. ${notes.join(' · ')}`);
    } catch (e) {
      showToast(e instanceof ApiError ? e.message : 'Couriers could not be fetched.');
    } finally { setFetching(false); }
  };

  useEffect(() => { if (assign) apiFetch('/v1/admin/rate-cards').then((d) => setCards(d.items || [])).catch(() => { }); }, [assign]);

  const byProvider = useMemo(() => {
    const groups = new Map();
    for (const s of setup?.services || []) { if (!groups.has(s.provider_name)) groups.set(s.provider_name, []); groups.get(s.provider_name).push(s); }
    return [...groups.entries()];
  }, [setup]);

  const patchSlab = (key, patch) => setSlabs((all) => all.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  const patchCell = (key, zone, col, value) => setSlabs((all) => all.map((s) => (s.key === key ? { ...s, zones: { ...s.zones, [zone]: { ...s.zones[zone], [col]: value } } } : s)));
  const serviceOf = (id) => setup.services.find((x) => x.id === id);
  const validate = () => validateSlabs(slabs, setup.services);

  const save = async () => {
    const problem = validate();
    setSaveProblem(problem);
    if (problem) { showToast(problem, 'error'); return; }
    setBusy(true);
    try {
      const { rates, access, used } = buildRatePayload(slabs, offered, setup.services);
      await apiFetch(`/v1/admin/sellers/${sellerId}/rate-cards`, { method: 'POST', body: { name: cardName.trim().length >= 2 ? cardName.trim() : `Rates for ${setup.seller.legal_name}`, rates, access, replaceAll: true } });
      // A courier that was on for the seller and is now switched off.
      for (const service of setup.services) if (service.access_state === 'enabled' && !used.has(service.id)) await adminApi.setSellerCourierAccess(sellerId, { serviceId: service.id, state: 'disabled', accountMode: 'platform', codEnabled: false, autoAssignEligible: true }).catch(() => { });
      showToast('Rates saved. New bookings use them; shipments already booked keep their price.');
      router.push(`/admin/rate-cards/${sellerId}`);
    } catch (e) { const why = errText(e, 'Rates could not be saved'); setSaveProblem(why); showToast(why, 'error'); } finally { setBusy(false); }
  };

  const copyCard = async () => {
    if (!copyFrom || !(await askConfirm({ title: 'Are you sure?', message: cards.find((c) => c.id === copyFrom)?.platform ? 'Copy the courier COST prices onto this seller? Until you raise them and save, the seller is charged exactly what the courier charges NEXGO (no margin). It replaces the card shown here.' : 'Copy that seller’s rate card onto this seller? It replaces the card shown here (shipments already booked keep their price).', confirmLabel: 'Yes, continue', danger: true }))) return;
    setBusy(true);
    try { await apiFetch(`/v1/admin/sellers/${sellerId}/assign-rate-card`, { method: 'POST', body: { sourceRateCardId: copyFrom } }); showToast('Rate card copied.'); setCopyFrom(''); await load(); }
    catch (e) { showToast(errText(e, 'Rate card could not be copied'), 'error'); } finally { setBusy(false); }
  };

  const pad = mobile ? '14px 12px 42px' : '18px 28px 48px';
  if (error) return <div style={{ padding: pad }}><div style={{ ...CARD, padding: 28, color: 'var(--ops-muted)' }}>{error instanceof ApiError && error.status === 401 ? 'Sign in as a platform administrator.' : error instanceof ApiError && error.status === 404 ? 'This seller was not found.' : 'The rate card could not be loaded.'} <Btn onClick={() => router.push('/admin/rate-cards')}>Back to rate cards</Btn></div></div>;
  if (!setup) return <div style={{ padding: pad }}><div style={{ ...CARD, padding: 28, color: 'var(--ops-muted)' }}>Loading…</div></div>;

  const header = (
    <div style={{ ...CARD, padding: 16, marginBottom: 14, display: 'flex', gap: 12, justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
      <div><b style={{ fontSize: 16, color: 'var(--ops-heading)' }}>{setup.seller.legal_name}</b> <span style={{ marginLeft: 8, fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontWeight: 700, fontSize: 12.5 }}>{setup.seller.nexgo_code}</span>
        <div style={{ color: 'var(--ops-muted)', fontSize: 12.5, marginTop: 3 }}>{setup.card ? `Active rate card: ${setup.card.name} (since ${dateOnly(setup.card.effective_from)})` : 'No rate card assigned yet'}</div></div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Btn onClick={() => router.push('/admin/rate-cards')}>All rate cards</Btn>
        {assign ? <Btn onClick={() => router.push(`/admin/rate-cards/${sellerId}`)}>View rate card</Btn> : <Btn primary onClick={() => router.push(`/admin/rate-cards/${sellerId}/assign`)}>Assign courier &amp; rates</Btn>}
      </div>
    </div>
  );

  // ---------- view: read only ----------
  if (!assign) {
    return <ViewMode sellerId={sellerId} />;
  }

  // ---------- assign: editor (same layout as SwiftCourier's "Shipping Rate Configuration") ----------
  const IN = { ...FIELD, height: 46, textAlign: 'center', padding: '0 6px', minWidth: 56, borderRadius: 12 };
  const SUB = { padding: '10px 4px 0', textAlign: 'center', fontSize: 12.5, color: 'var(--ops-muted)', fontWeight: 500 };
  const services = setup.services;
  const addConfig = () => setSlabs((all) => [...all, blankSlab('')]);
  const pickCourier = (key, serviceId) => {
    // A second configuration for the same courier is a heavier slab: it starts where the heaviest existing one's first weight ends.
    const svc = serviceOf(serviceId);
    patchSlab(key, { serviceId, fromKg: nextSlabStartKg(slabs, key, serviceId) });
    // COD is on by default only for a courier the seller did not have before; an existing choice is kept.
    if (svc) setOffered((o) => ({ ...o, [serviceId]: { on: true, cod: o[serviceId]?.on ? o[serviceId].cod : !!svc.supports_cod } }));
  };
  const zoneHead = (zl) => zl.replace('Metro to metro', 'Metro').replace('North-East & J&K', 'NE / J&K');
  return (
    <div style={{ padding: pad }}>
      <div style={{ ...CARD, padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '18px 30px', display: 'flex', gap: 16, alignItems: 'center', borderBottom: '1px solid var(--ops-border)' }}>
          <span aria-hidden style={{ width: 50, height: 50, borderRadius: '50%', background: 'var(--ac, #3877fc)', color: '#fff', display: 'grid', placeItems: 'center', fontWeight: 800, fontSize: 19 }}>{String(setup.seller.legal_name || '?').slice(0, 1).toUpperCase()}</span>
          <div><b style={{ fontSize: 18, color: 'var(--ops-heading)' }}>{setup.seller.legal_name}</b><div style={{ color: 'var(--ops-muted)', fontSize: 13.5 }}>NEXGO ID: {setup.seller.nexgo_code}</div></div>
        </div>
        <div style={{ padding: '26px 30px 30px' }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', marginBottom: 20 }}>
            <h2 style={{ margin: 0, fontSize: 26, color: 'var(--ops-heading)' }}>Shipping Rate Configuration</h2>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <button type="button" onClick={addConfig} style={{ height: 46, padding: '0 24px', borderRadius: 12, border: '2px solid var(--ac, #3877fc)', background: 'transparent', color: 'var(--ac, #3877fc)', fontWeight: 740, fontSize: 15, cursor: 'pointer' }}>+&nbsp; Add New Configuration</button>
              <Btn disabled={fetching} onClick={fetchCouriers}>{fetching ? 'Fetching couriers…' : '⟳ Fetch couriers'}</Btn>
            </div>
          </div>

          <div style={{ fontSize: 12.5, color: 'var(--ops-muted)', lineHeight: 1.6 }}>Need a special rate for a weight band such as 2 kg? Add another configuration for the same courier, set <b>Weight (kg)</b> to 2, and open <b>COD charges and weight slab start</b> to choose from which weight that band begins (for example 1.5 kg). Parcels at or above that start weight use this configuration; lighter parcels keep using the earlier one.</div>
          {!slabs.length && <div style={{ border: '1px dashed var(--ops-border)', borderRadius: 12, padding: 28, textAlign: 'center', color: 'var(--ops-muted)' }}>No configuration yet. Click <b>+ Add New Configuration</b>.</div>}
          {slabs.map((s, n) => {
            const svc = serviceOf(s.serviceId);
            return (
              <div key={s.key} style={{ border: '1px solid var(--ops-border)', borderRadius: 12, overflow: 'hidden', marginBottom: 18 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 20px', background: 'var(--ops-surface-2, #f6f8fc)' }}>
                  <b style={{ fontSize: 15, color: 'var(--ops-heading)', fontWeight: 600 }}>Rate Configuration #{n + 1}</b>
                  <button type="button" aria-label={`Remove configuration ${n + 1}`} onClick={() => setSlabs((all) => all.filter((x) => x.key !== s.key))} style={{ width: 36, height: 36, borderRadius: '50%', border: 'none', background: '#FDECEC', color: '#D93636', fontSize: 15, fontWeight: 800, cursor: 'pointer' }}>✕</button>
                </div>
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 1080 }}>
                    <thead>
                      <tr>
                        <th style={{ ...TH, textAlign: 'left', width: COURIER_COL, minWidth: COURIER_COL, maxWidth: COURIER_COL }}>Courier</th><th style={{ ...TH, minWidth: 80 }}>Mode</th><th style={{ ...TH, minWidth: 100 }}>Weight (kg)</th>
                        {ZONES.map(([z, zl]) => <th key={z} colSpan={2} style={TH}>{zoneHead(zl)}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      <tr><td colSpan={3} />{ZONES.map(([z]) => [<td key={`${z}f`} style={SUB}>Fwd</td>, <td key={`${z}r`} style={SUB}>RTO</td>])}</tr>
                      <tr>
                        <td style={{ padding: '6px 10px 4px', width: COURIER_COL, minWidth: COURIER_COL, maxWidth: COURIER_COL }}>
                          <CourierPicker services={services.filter((x) => !modeBy[s.key] || x.type === modeBy[s.key] || x.id === s.serviceId)} value={s.serviceId} onChange={(id) => pickCourier(s.key, id)} />
                          {/* Kept next to the courier (it used to sit in the collapsed section below, so couriers were saved as prepaid only by mistake). */}
                          {svc && (svc.supports_cod
                            ? <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, marginTop: 6, cursor: 'pointer', fontWeight: 700, color: offered[svc.id]?.cod ? '#137D50' : '#9B6500' }}><input type="checkbox" checked={!!offered[svc.id]?.cod} onChange={(e) => setOffered((o) => ({ ...o, [svc.id]: { ...o[svc.id], on: true, cod: e.target.checked } }))} /> {offered[svc.id]?.cod ? 'COD allowed' : 'Prepaid only: tick to allow COD'}</label>
                            : <small style={{ display: 'block', marginTop: 6, fontSize: 11.5, color: '#9B6500' }}>This courier does not take COD (prepaid only)</small>)}
                        </td>
                        <td rowSpan={2} style={{ padding: '6px 10px', verticalAlign: 'middle' }}><select aria-label="Air or surface" title="Pick Air or Surface to narrow the courier list" style={{ ...IN, fontSize: 12, width: 92, margin: '0 auto', display: 'block' }} value={modeBy[s.key] ?? svc?.type ?? ''} onChange={(e) => setModeBy((m) => ({ ...m, [s.key]: e.target.value }))}><option value="">All modes</option>{[...new Set(['surface', 'air', ...services.map((x) => x.type)])].map((t) => <option key={t} value={t}>{String(t).replace(/^./, (c) => c.toUpperCase())}</option>)}</select></td>
                        <td rowSpan={2} style={{ padding: '6px 10px', verticalAlign: 'middle' }}><input aria-label="Weight in kg" style={{ ...IN, width: 84, margin: '0 auto', display: 'block' }} inputMode="decimal" value={s.baseKg} onChange={(e) => patchSlab(s.key, { baseKg: e.target.value })} /></td>
                        {ZONES.map(([z, zl]) => [
                          <td key={`${z}f`} style={{ padding: '6px 4px 4px' }}><input aria-label={`${zl} forward first weight`} style={IN} inputMode="decimal" value={s.zones[z].fwdBase} onChange={(e) => patchCell(s.key, z, 'fwdBase', e.target.value)} /></td>,
                          <td key={`${z}r`} style={{ padding: '6px 4px 4px' }}><input aria-label={`${zl} RTO first weight`} style={IN} inputMode="decimal" value={s.zones[z].rtoBase} onChange={(e) => patchCell(s.key, z, 'rtoBase', e.target.value)} /></td>,
                        ])}
                      </tr>
                      <tr>
                        <td style={{ padding: '4px 10px 14px' }}><input aria-label="Additional weight in kg" placeholder="Addition" style={{ ...IN, textAlign: 'left', width: '100%' }} inputMode="decimal" value={s.addKg} onChange={(e) => patchSlab(s.key, { addKg: e.target.value })} /></td>
                        {ZONES.map(([z, zl]) => [
                          <td key={`${z}f`} style={{ padding: '4px 4px 14px' }}><input aria-label={`${zl} forward additional weight`} style={IN} inputMode="decimal" value={s.zones[z].fwdAdd} onChange={(e) => patchCell(s.key, z, 'fwdAdd', e.target.value)} /></td>,
                          <td key={`${z}r`} style={{ padding: '4px 4px 14px' }}><input aria-label={`${zl} RTO additional weight`} style={IN} inputMode="decimal" value={s.zones[z].rtoAdd} onChange={(e) => patchCell(s.key, z, 'rtoAdd', e.target.value)} /></td>,
                        ])}
                      </tr>
                    </tbody>
                  </table>
                </div>
                <details style={{ borderTop: '1px solid var(--ops-border)', padding: '10px 20px' }}>
                  <summary style={{ cursor: 'pointer', fontSize: 13, color: 'var(--ops-muted)' }}>COD charges and weight slab start</summary>
                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', padding: '12px 0 4px', alignItems: 'end' }}>
                    <Label>COD charge (₹)<input style={{ ...FIELD, width: 110 }} inputMode="decimal" value={s.codFee} onChange={(e) => patchSlab(s.key, { codFee: e.target.value })} /></Label>
                    <Label>COD (% of order value)<input style={{ ...FIELD, width: 150 }} inputMode="decimal" value={s.codPct} onChange={(e) => patchSlab(s.key, { codPct: e.target.value })} /></Label>
                    <Label>Slab starts at (kg)<input style={{ ...FIELD, width: 110 }} inputMode="decimal" value={s.fromKg} onChange={(e) => patchSlab(s.key, { fromKg: e.target.value })} /></Label>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ops-muted)', paddingBottom: 6 }}>A parcel above the weight is one shipment, charged base + additional weight. If the courier product does not take that weight, the next product of the same courier carries it.</div>
                </details>
              </div>
            );
          })}
        </div>
      </div>

      <div style={{ position: 'sticky', bottom: 0, padding: '12px 0', display: 'flex', gap: 10, alignItems: 'center', background: 'var(--ops-bg, transparent)', flexWrap: 'wrap' }}>
        <Btn primary disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save rates'}</Btn>
        <Btn disabled={busy} onClick={() => router.push('/admin/rate-cards')}>Cancel</Btn>
        {saveProblem && <span role="alert" style={{ color: '#B42318', fontSize: 13, fontWeight: 650, maxWidth: 520 }}>Not saved: {saveProblem}</span>}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          <select aria-label="Copy a rate card" style={{ ...FIELD, width: 260 }} value={copyFrom} onChange={(e) => setCopyFrom(e.target.value)}><option value="">Copy rates from…</option>{cards.filter((c) => c.seller_name !== setup.seller.legal_name).map((c) => <option key={c.id} value={c.id}>{c.platform ? 'Courier cost prices (no margin)' : `${c.seller_name} (${c.nexgo_code}) · ${c.name}`}</option>)}</select>
          <Btn disabled={!copyFrom || busy} onClick={copyCard}>Copy</Btn>
        </span>
      </div>
    </div>
  );
}
