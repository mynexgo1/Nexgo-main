'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { apiFetch, ApiError, WALLET_CHANGED_EVENT } from '@/lib/api';
import { useAppState } from '@/lib/AppStateContext';
import { ONBOARDING_EVENT, kycProgress, onboardingStep, setupOpen, shipReady } from '@/lib/onboarding';
import * as T from '@/lib/theme';
import { BLUE, Btn, CARD } from './Kit';

// The agreement the seller accepts (opens the real page in a new tab); every other policy is only linked in the footer line.
const AGREEMENT = ['NEXGO Seller Agreement (Terms of Service)', '/terms'];
const OTHER_POLICIES = [['Privacy Policy', '/privacy-policy'], ['Shipping SOP', '/shipping-sop'], ['Refund & Cancellation Policy', '/refund-policy'], ['Cookie Policy', '/cookie-policy'], ['API Terms', '/api-terms']];

const kycNeedsAction = (me) => ['unsubmitted', 'rejected'].includes(me?.onboarding?.kycStatus);

/** "Set up your account" card: progress bar plus the three KYC steps. Shown on every page until KYC is verified. */
function KycProgress({ me, mobile }) {
  const progress = kycProgress(me);
  if (!progress) return null;
  const { steps, done, total } = progress;
  return (
    <section aria-label="KYC progress" style={{ ...CARD, margin: mobile ? 12 : '16px 24px', padding: mobile ? 14 : '16px 20px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
        <strong style={{ fontSize: 15, color: T.TEXT, whiteSpace: 'nowrap' }}>Set up your NEXGO account</strong>
        <div style={{ flex: 1, height: 6, borderRadius: 3, background: T.BORDER }}><div style={{ width: `${(done / total) * 100}%`, height: '100%', borderRadius: 3, background: BLUE }} /></div>
        <span style={{ fontSize: 13, fontWeight: 700, color: T.TEXT_SECONDARY }}>{done}/{total}</span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : `repeat(${total}, 1fr)`, gap: mobile ? 10 : 16, marginTop: 14 }}>
        {steps.map((s) => (
          <div key={s.id} style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <span style={{ width: 22, height: 22, borderRadius: '50%', flex: 'none', display: 'grid', placeItems: 'center', fontSize: 12, fontWeight: 800, background: s.state === 'done' ? '#16A34A' : 'transparent', color: s.state === 'done' ? '#fff' : T.TEXT_MUTED, border: s.state === 'done' ? 'none' : `2px solid ${s.state === 'current' ? BLUE : T.BORDER}` }}>{s.state === 'done' ? '✓' : ''}</span>
            <span><span style={{ display: 'block', fontSize: 13, fontWeight: 700, color: T.TEXT }}>{s.label}</span><span style={{ display: 'block', fontSize: 12, color: s.state === 'done' ? '#16A34A' : T.TEXT_MUTED }}>{s.state === 'done' ? 'Completed' : s.hint}</span></span>
          </div>
        ))}
      </div>
      {kycNeedsAction(me) && <div style={{ marginTop: 14 }}><Link href="/settings/kyc" style={{ color: BLUE, fontSize: 13.5, fontWeight: 700, textDecoration: 'none' }}>{me.onboarding.kycStatus === 'rejected' ? 'Fix and resubmit your KYC →' : 'Add your KYC documents →'}</Link></div>}
    </section>
  );
}

/** "Get ready to ship": what is still missing before the first booking (warehouse, couriers, wallet money). Gone for good once all three are done. */
function ShipChecklist({ me, mobile }) {
  if (shipReady(me)) return null;
  const s = me.setup;
  const items = [
    [s.warehouse, 'Add a pickup warehouse', 'Where couriers collect parcels', '/settings/warehouse', 'Add warehouse'],
    [s.couriers, 'Couriers assigned', 'NEXGO enables couriers and rates for your account; contact support if this stays open', '/support/tickets', 'Contact support'],
    [s.wallet, 'Add money to your wallet', 'Each booking is charged to the wallet', '/billing', 'Recharge wallet'],
  ];
  return (
    <section aria-label="Get ready to ship" style={{ ...CARD, margin: mobile ? 12 : '16px 24px', padding: mobile ? 14 : '14px 20px' }}>
      <strong style={{ fontSize: 15, color: T.TEXT }}>Get ready to ship</strong>
      <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : 'repeat(3, 1fr)', gap: mobile ? 10 : 16, marginTop: 12 }}>
        {items.map(([done, label, hint, href, action]) => (
          <div key={label} style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <span style={{ width: 22, height: 22, borderRadius: '50%', flex: 'none', display: 'grid', placeItems: 'center', fontSize: 12, fontWeight: 800, background: done ? '#16A34A' : 'transparent', color: done ? '#fff' : T.TEXT_MUTED, border: done ? 'none' : `2px solid ${T.BORDER}` }}>{done ? '✓' : ''}</span>
            <span><span style={{ display: 'block', fontSize: 13, fontWeight: 700, color: T.TEXT }}>{label}</span><span style={{ display: 'block', fontSize: 12, color: T.TEXT_MUTED }}>{hint}</span>{!done && <Link href={href} style={{ display: 'inline-block', marginTop: 4, color: BLUE, fontSize: 12.5, fontWeight: 700, textDecoration: 'none' }}>{action} →</Link>}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Step 1: the owner reads and accepts the seller agreement. The API stores who accepted which version, and when. */
function Agreement({ me, onAccepted, mobile }) {
  const { showToast } = useAppState();
  const [checked, setChecked] = useState(false); const [busy, setBusy] = useState(false);
  const isOwner = me?.role === 'owner';
  const accept = async () => {
    setBusy(true);
    try { await apiFetch('/v1/seller/agreement', { method: 'POST', body: {} }); showToast('Agreement accepted'); onAccepted(); }
    catch (e) { showToast(e instanceof ApiError ? e.message : 'The agreement could not be saved', 'error'); }
    finally { setBusy(false); }
  };
  return (
    <section aria-label="Welcome" style={{ ...CARD, margin: mobile ? 12 : '16px 24px', padding: mobile ? 16 : 22 }}>
      <h2 style={{ margin: 0, fontSize: 19, color: T.TEXT }}>Welcome to NEXGO{me?.full_name ? `, ${me.full_name}` : ''}</h2>
      <p style={{ margin: '8px 0 14px', color: T.TEXT_SECONDARY, fontSize: 13.5, lineHeight: 1.6 }}>To create orders and book shipments, please read and accept the NEXGO seller agreement.</p>
      <a href={AGREEMENT[1]} target="_blank" rel="noreferrer" style={{ display: 'inline-block', marginBottom: 16, color: BLUE, fontSize: 14, fontWeight: 700, textDecoration: 'none' }}>{AGREEMENT[0]} ↗</a>
      <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: isOwner ? 'pointer' : 'not-allowed', fontSize: 13.5, color: T.TEXT, lineHeight: 1.5 }}>
        <input type="checkbox" checked={checked} disabled={!isOwner} onChange={(e) => setChecked(e.target.checked)} style={{ width: 18, height: 18, marginTop: 2, accentColor: BLUE }} />
        <span>I have read and agree to the seller agreement, I am authorised to act for this business, and the details I provide are true.</span>
      </label>
      {!isOwner && <p style={{ margin: '12px 0 0', color: T.AMBER, fontSize: 13 }}>Only the account owner can accept the agreement. Ask the owner to sign in and accept it.</p>}
      <div style={{ marginTop: 18 }}><Btn primary disabled={!checked || busy || !isOwner} onClick={accept} style={{ height: 44, padding: '0 26px' }}>{busy ? 'Saving…' : 'Accept and continue'}</Btn></div>
      <div style={{ marginTop: 18, paddingTop: 12, borderTop: `1px solid ${T.BORDER}`, display: 'flex', flexWrap: 'wrap', gap: '6px 16px', fontSize: 12 }}>
        {OTHER_POLICIES.map(([label, href]) => <a key={href} href={href} target="_blank" rel="noreferrer" style={{ color: T.TEXT_MUTED, textDecoration: 'none' }}>{label}</a>)}
      </div>
    </section>
  );
}

/**
 * Wraps the seller app. Nothing is hidden: every page (dashboard, track, reports...) always renders. Until KYC is verified the
 * "Set up your account" checklist sits on top of every page, and until the agreement is accepted a welcome card with the
 * agreement sits under it. The server still refuses to create orders or book shipments before the agreement is accepted.
 */
export default function OnboardingGate({ children, mobile }) {
  const [me, setMe] = useState(null); const [loaded, setLoaded] = useState(false);
  // Safety net: if the status request is slow, show the page after 1.5 s anyway.
  useEffect(() => { const t = setTimeout(() => setLoaded(true), 1500); return () => clearTimeout(t); }, []);
  const pathname = usePathname();
  const { showToast } = useAppState();
  const lastRead = useRef(0);
  // A failed check keeps the last known status, so a card neither disappears nor returns because of a network error.
  const load = useCallback(() => { lastRead.current = Date.now(); return apiFetch('/v1/seller/me').then(setMe).catch(() => {}).finally(() => setLoaded(true)); }, []);
  useEffect(() => { load(); window.addEventListener(ONBOARDING_EVENT, load); return () => window.removeEventListener(ONBOARDING_EVENT, load); }, [load]);

  // While a setup card is showing, check again on every page change, when the tab is shown again, after a recharge and once a minute: a step finished by an
  // admin (KYC, couriers, wallet money) then ticks itself and the last one removes the card without a refresh. Nothing is asked once the setup is complete.
  const open = setupOpen(me);
  useEffect(() => {
    if (!open) return undefined;
    const check = () => { if (document.visibilityState === 'visible' && Date.now() - lastRead.current > 2000) load(); };
    check();
    window.addEventListener(WALLET_CHANGED_EVENT, load); document.addEventListener('visibilitychange', check);
    const interval = setInterval(check, 60000);
    return () => { clearInterval(interval); window.removeEventListener(WALLET_CHANGED_EVENT, load); document.removeEventListener('visibilitychange', check); };
  }, [open, pathname, load]);

  // The welcome card lives on the dashboard only. Elsewhere a seller who has not accepted yet gets one short toast per visit.
  const needsAgreement = onboardingStep(me) === 'agreement';
  const onDashboard = pathname === '/dashboard';
  useEffect(() => {
    if (!needsAgreement || onDashboard || sessionStorage.getItem('nx_agreement_hint')) return;
    sessionStorage.setItem('nx_agreement_hint', '1');
    showToast('Accept the NEXGO seller agreement on your Dashboard to start creating orders.');
  }, [needsAgreement, onDashboard, showToast]);

  return (
    <>
      <KycProgress me={me} mobile={mobile} />
      <ShipChecklist me={me} mobile={mobile} />
      {needsAgreement && onDashboard && <Agreement me={me} onAccepted={load} mobile={mobile} />}
      {/* The page stays invisible (but keeps its place) until the cards above have settled, so nothing visible jumps down when they appear. */}
      <div style={{ display: 'contents', visibility: loaded ? 'visible' : 'hidden' }}>{children}</div>
    </>
  );
}
