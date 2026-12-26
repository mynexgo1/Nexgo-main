'use client';

import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'motion/react';
import { useAppState } from '@/lib/AppStateContext';
import * as T from '@/lib/theme';
import NMark from './NMark';
import { adminApi, ApiError } from '@/lib/api';


// The card stays white in both colour modes, so pin the light-mode tokens for everything inside it.
const WHITE_CARD_TOKENS = { '--nx-surface': '#ffffff', '--nx-surface-soft': '#fafbfd', '--nx-border': '#d8e0e7', '--nx-divider': '#e8edf1', '--nx-input-border': '#c6d1da', '--nx-text': '#17212b', '--nx-text-label': '#334454', '--nx-text-secondary': '#647587', '--nx-text-muted': '#8391a0', '--nx-text-faint': '#a5b0ba' };

export default function AdminLogin() {
  const router = useRouter();
  const { nav, vw, theme, toggleTheme } = useAppState();
  const [showPassword, setShowPassword] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mfaToken, setMfaToken] = useState(null);
  const [mfaCode, setMfaCode] = useState('');
  const [otp, setOtp] = useState(null); // e-mailed code step: { token, sentTo, until } (until = when the code stops working, by this browser's clock)
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [sending, setBusy] = useState(false);
  const [navigating, startTransition] = useTransition();
  const busy = sending || navigating;
  // Ticks once a second while a code is waiting, for the countdown; the server enforces the same limit.
  useEffect(() => { if (!otp?.until) return undefined; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [otp?.until]);
  const otpLeft = otp?.until ? Math.max(0, Math.ceil((otp.until - now) / 1000)) : null;
  const otpExpired = otpLeft === 0;
  const untilFrom = (secs) => (Number(secs) > 0 ? Date.now() + Number(secs) * 1000 : null);
  const mobile = vw <= T.MOBILE_BREAK;
  const dark = theme === 'dark';
  
  async function submitPassword(event) {
    event.preventDefault();
    if (busy) return;
    setError(''); setBusy(true);
    try {
      const result = await adminApi.login(email, password);
      if (result.requiresMfa) { setMfaToken(result.mfaToken); return; }
      if (result.requiresEmailOtp) { setOtp({ token: result.otpToken, sentTo: result.sentTo, until: untilFrom(result.expiresInSeconds) }); setNow(Date.now()); setNotice((result.emailed ? 'We sent a 6-digit code to ' + result.sentTo + '.' : 'The code email could not be sent. Press Resend code.') + (result.devCode ? ' (local development code: ' + result.devCode + ')' : '')); return; }
      // Signed in with the e-mailed temporary password: go straight to choosing a new one.
      if (result.mustChangePassword) { router.push(`/reset-password?token=${encodeURIComponent(result.resetToken)}&admin=1`); return; }
      startTransition(() => nav('a-overview'));
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? 'Incorrect email or password.' : err instanceof ApiError && err.status === 429 ? 'Too many attempts. Wait a minute and try again.' : 'Something went wrong. Try again.');
    } finally { setBusy(false); }
  }

  async function sendTemporaryPassword() {
    setError(''); setNotice('');
    if (!/^\S+@\S+\.\S+$/.test(email)) { setError('Enter your work email above first, then choose Forgot password.'); return; }
    setBusy(true);
    try {
      await adminApi.forgotPassword(email);
      setNotice('If that email belongs to a platform admin, a temporary password has been sent. Sign in with it and you will be asked to set your own.');
    } catch (err) {
      setError(err instanceof ApiError && err.status === 429 ? 'Too many requests. Wait a minute and try again.' : 'Something went wrong. Try again.');
    } finally { setBusy(false); }
  }

  async function resendOtp() {
    setError(''); setNotice(''); setBusy(true);
    try { const r = await adminApi.resendEmailOtp(otp.token); if (r.sent) { setOtp((o) => ({ ...o, until: untilFrom(r.expiresInSeconds) })); setNow(Date.now()); setMfaCode(''); } setNotice(r.sent ? 'A new code was sent to ' + otp.sentTo + '. The old one no longer works.' : 'The email could not be sent. Try again in a minute.'); }
    catch (err) { setError(err instanceof ApiError && err.status === 429 ? 'Wait a minute before asking for another code.' : err instanceof ApiError && err.status === 401 ? err.message : 'Something went wrong. Try again.'); }
    finally { setBusy(false); }
  }

  async function submitMfa(event) {
    event.preventDefault();
    if (busy) return;
    setError(''); setBusy(true);
    try {
      if (otp) {
        const step = await adminApi.verifyEmailOtp(otp.token, mfaCode);
        if (step.requiresMfa) { setMfaToken(step.mfaToken); setOtp(null); setMfaCode(''); setNotice(''); return; } // authenticator-app step comes next
      } else await adminApi.verifyMfa(mfaToken, mfaCode);
      startTransition(() => nav('a-overview'));
    } catch (err) {
      setError(otp && err instanceof ApiError && err.status === 401 ? err.message : err instanceof ApiError && err.status === 401 ? 'That code didn’t work — check the time on your authenticator app.' : 'Something went wrong. Try again.');
    } finally { setBusy(false); }
  }
  const field = {
    width: '100%', height: 42, padding: '0 12px', border: '1px solid var(--nx-input-border)',
    borderRadius: 9, outline: 'none', background: 'var(--nx-surface)', color: 'var(--nx-text)',
    font: 'inherit', fontSize: 14,
  };

  return (
    <main style={{ minHeight: '100vh', display: 'grid', gridTemplateColumns: mobile ? '1fr' : '1.05fr .95fr', position: 'relative', fontFamily: T.SANS }}>
      <div style={{ position: 'absolute', inset: 0, zIndex: 0, pointerEvents: 'none', backgroundImage: ['linear-gradient(rgba(5,14,29,.57),rgba(5,14,29,.57))', 'url(/admin-login-hub.png)'].join(', '), backgroundSize: 'cover', backgroundPosition: 'center 48%' }} />

      {!mobile && <section style={{ position: 'relative', zIndex: 1, minHeight: '100vh', padding: '48px 52px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', background: dark ? 'rgba(8,19,39,.76)' : 'rgba(12,26,51,.65)', backdropFilter: 'blur(7px)', color: '#fff' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <NMark size={30} />
          <div><div style={{ fontSize: 15, fontWeight: 800, letterSpacing: '.13em' }}>NEXGO</div><div style={{ marginTop: 3, fontSize: 10, color: '#9BB0CA', fontWeight: 750, letterSpacing: '.1em', textTransform: 'uppercase' }}>Platform operations</div></div>
        </div>

        <div style={{ maxWidth: 435 }}>
          <div style={{ marginBottom: 16, color: '#79D8CE', fontSize: 11, fontWeight: 800, letterSpacing: '.1em', textTransform: 'uppercase' }}>Internal control centre</div>
          <h1 style={{ margin: 0, fontSize: 33, lineHeight: 1.22, letterSpacing: '-.025em', fontWeight: 650 }}>Run a calmer, more reliable shipping network.</h1>
          <p style={{ margin: '13px 0 0', color: '#B8C7D9', fontSize: 13.5, lineHeight: 1.65 }}>Monitor sellers, courier partners, money movement, and every operational exception from one secure workspace.</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 26 }}>
            {['Network health', 'Seller onboarding', 'Courier SLA', 'COD control'].map(label => <span key={label} style={{ padding: '5px 11px', border: '1px solid rgba(255,255,255,.18)', borderRadius: 99, color: '#DDE8F3', fontSize: 11.5, fontWeight: 650 }}><span style={{ marginRight: 6, color: T.ACCENT }}>•</span>{label}</span>)}
          </div>
        </div>
        <div style={{ color: '#849CB9', fontSize: 11.5 }}>© 2026 NEXGO Logistics Technologies Pvt. Ltd. · India</div>
      </section>}

      <section style={{ position: 'relative', zIndex: 1, minHeight: '100vh', padding: mobile ? 20 : 40, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <motion.button whileTap={{ scale: .94 }} onClick={toggleTheme} aria-label="Toggle colour mode" style={{ position: 'absolute', top: mobile ? 18 : 24, right: mobile ? 18 : 24, width: 37, height: 37, border: '1px solid var(--nx-glass-border)', borderRadius: 10, background: 'var(--nx-glass-1)', backdropFilter: 'blur(14px)', color: T.ACCENT, cursor: 'pointer', fontSize: 16 }}>{dark ? '☾' : '☀'}</motion.button>
        <div style={{ width: 'min(100%, 400px)', padding: mobile ? '29px 26px 26px' : '32px 34px 29px', background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: 16, boxShadow: '0 1px 1px rgba(15,23,42,.05), 0 24px 60px rgba(6,12,10,.35)', ...WHITE_CARD_TOKENS }}>
          {mobile && <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}><NMark size={28} /><div style={{ fontSize: 14, fontWeight: 800, letterSpacing: '.13em', color: T.TEXT }}>NEXGO</div></div>}
          <div style={{ marginTop: mobile ? 25 : 0 }}>
            <div style={{ color: T.TEXT, fontSize: 23, lineHeight: 1.12, letterSpacing: '-.02em', fontWeight: 750 }}>{mfaToken || otp ? 'Verification code' : 'Admin sign in'}</div>
            <p style={{ margin: '6px 0 0', color: T.TEXT_SECONDARY, fontSize: 13, lineHeight: 1.55 }}>{otp ? 'Enter the 6-digit code we emailed you.' : mfaToken ? 'Enter the 6-digit code from your authenticator app.' : 'Access the NEXGO platform operations workspace.'}</p>
          </div>
          {error && <div style={{ marginTop: 15, padding: '10px 12px', borderRadius: 8, background: 'rgba(178,58,43,.1)', border: '1px solid rgba(178,58,43,.25)', color: '#B23A2B', fontSize: 12.5, fontWeight: 600 }}>{error}</div>}
          
          {notice && <div role="status" style={{ marginTop: 15, padding: '10px 12px', borderRadius: 8, background: 'rgba(31,138,76,.1)', border: '1px solid rgba(31,138,76,.25)', color: '#1F6B3D', fontSize: 12.5, lineHeight: 1.5 }}>{notice}</div>}

          {mfaToken || otp ? (
            <form key="submitMfa" className="nx-auth" onSubmit={submitMfa} style={{ display: 'grid', gap: 15, marginTop: 20 }}>
              <label style={{ display: 'grid', gap: 6 }}><span style={{ color: T.TEXT_LABEL, fontSize: 12.5, fontWeight: 650 }}>6-digit code <span style={{ color: T.RED }}>*</span></span><input aria-label="Verification code" value={mfaCode} onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" placeholder="000000" autoFocus autoComplete="one-time-code" style={{ ...field, fontVariantNumeric: 'tabular-nums', letterSpacing: '.3em', textAlign: 'center' }} /></label>
              {otp && otpLeft !== null && <div role="status" style={{ textAlign: 'center', fontSize: 12.5, fontWeight: 700, color: otpExpired ? T.RED : otpLeft <= 60 ? '#B45309' : T.TEXT_SECONDARY }}>{otpExpired ? 'This code has expired. Press Resend code for a new one.' : `Code expires in ${Math.floor(otpLeft / 60)}:${String(otpLeft % 60).padStart(2, '0')}`}</div>}
              <motion.button whileTap={{ scale: .98 }} type="submit" aria-busy={busy} disabled={busy || mfaCode.length !== 6 || (!!otp && otpExpired)} style={{ height: 41, marginTop: 2, border: 0, borderRadius: 8, background: '#1a6aa3', color: '#fff', cursor: busy ? 'default' : 'pointer', opacity: busy || mfaCode.length !== 6 || (!!otp && otpExpired) ? .6 : 1, fontSize: 14, fontWeight: 700, boxShadow: '0 9px 18px rgba(15,31,61,.2)' }}>{busy ? 'Verifying…' : 'Verify and sign in'}</motion.button>
              {otp && <button type="button" onClick={resendOtp} disabled={busy} style={{ border: 0, background: 'transparent', color: '#1a6aa3', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' }}>Resend code</button>}
              <div onClick={() => { setMfaToken(null); setOtp(null); setMfaCode(''); setError(''); setNotice(''); }} style={{ textAlign: 'center', color: T.TEXT_SECONDARY, fontSize: 12, cursor: 'pointer' }}>← Back to password</div>
            </form>
          ) : (
            <form key="submitPassword" className="nx-auth" onSubmit={submitPassword} style={{ display: 'grid', gap: 15, marginTop: 20 }}>
              <label style={{ display: 'grid', gap: 6 }}><span style={{ color: T.TEXT_LABEL, fontSize: 12.5, fontWeight: 650 }}>Work email <span style={{ color: T.RED }}>*</span></span><input aria-label="Work email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@nexgo.in" autoComplete="email" required style={field} /></label>
              <label style={{ display: 'grid', gap: 6 }}><span style={{ color: T.TEXT_LABEL, fontSize: 12.5, fontWeight: 650 }}>Password <span style={{ color: T.RED }}>*</span></span><span style={{ position: 'relative' }}><input aria-label="Password" type={showPassword ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" autoComplete="current-password" required style={{ ...field, paddingRight: 68 }} /><button type="button" onClick={() => setShowPassword(!showPassword)} style={{ position: 'absolute', top: 7, right: 8, height: 28, border: 0, borderRadius: 6, background: 'transparent', color: '#1a6aa3', cursor: 'pointer', fontSize: 12, fontWeight: 700 }}>{showPassword ? 'Hide' : 'Show'}</button></span></label>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, color: T.TEXT_SECONDARY, fontSize: 12 }}><span>Restricted to platform staff</span><button type="button" onClick={sendTemporaryPassword} disabled={busy} style={{ color: '#1a6aa3', fontWeight: 700, cursor: 'pointer', background: 'none', border: 0, padding: 0, fontSize: 12 }}>Forgot password?</button></div>
              <motion.button whileTap={{ scale: .98 }} type="submit" aria-busy={busy} disabled={busy} style={{ height: 41, marginTop: 2, border: 0, borderRadius: 8, background: '#1a6aa3', color: '#fff', cursor: busy ? 'default' : 'pointer', opacity: busy ? .7 : 1, fontSize: 14, fontWeight: 700, boxShadow: '0 9px 18px rgba(15,31,61,.2)' }}>{busy ? 'Signing in…' : 'Sign in to operations'}</motion.button>
            </form>
          )}
          <div style={{ marginTop: 21, paddingTop: 16, borderTop: '1px solid var(--nx-divider)', color: T.TEXT_MUTED, fontSize: 11.5, lineHeight: 1.55 }}>Protected workspace · Access is logged and governed by platform role permissions.</div>
          <div style={{ marginTop: 13, textAlign: 'center', color: T.TEXT_SECONDARY, fontSize: 11.5 }}>Need the seller workspace? <a href="/login" style={{ color: '#1a6aa3', fontWeight: 700 }}>Sign in as a seller</a></div>
        </div>
      </section>
    </main>
  );
}
