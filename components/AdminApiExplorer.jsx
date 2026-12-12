'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import SwaggerUI from 'swagger-ui-react';
import 'swagger-ui-react/swagger-ui.css';
import { useRouter } from 'next/navigation';
import { API_BASE } from '@/lib/api';
import { Btn, Spinner } from './Kit';

// Admin > API explorer: Swagger UI over every backend endpoint. The OpenAPI document is generated from backend/src/routes
// (`npm run api-spec`, scripts/build-api-spec.mjs) and served by /admin/api-docs/openapi.json only to a signed-in platform admin.
// "Try it out" calls the real API with this browser's session, so it acts on real data.

const SPEC_URL = '/admin/api-docs/openapi.json';
const AUTH_LABEL = { public: 'Public', seller: 'Seller session', admin: 'Admin session' };

function readCookie(name) {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

export default function AdminApiExplorer({ mobile }) {
  const [spec, setSpec] = useState(null);
  const router = useRouter();
  const [error, setError] = useState(null);
  const [auth, setAuth] = useState('all');
  const [allowSessionChange, setAllowSessionChange] = useState(false);
  const allowRef = useRef(false);
  useEffect(() => {
    let live = true;
    fetch(SPEC_URL, { credentials: 'include', cache: 'no-store' })
      .then(async (r) => {
        if (!live) return;
        if (r.ok) { setSpec(await r.json()); return; }
        setError(r.status === 401 ? 'Sign in as a platform admin to see the API explorer (your session has ended, or this is not an admin session).'
          : r.status === 403 ? 'Only a platform admin can open the API explorer.'
            : 'The API could not be reached to check your session. Try again in a moment.');
      })
      .catch(() => live && setError('The API explorer could not be loaded. Check your connection and try again.'));
    return () => { live = false; };
  }, []);

  // Requests go where the rest of the app sends them (same origin when /v1 is proxied), and session-changing calls are blocked here
  // unless the admin allows them: they would sign this browser in or out (seller and admin share the session cookie).
  const sessionChanging = useMemo(() => {
    const set = new Set();
    for (const [path, methods] of Object.entries(spec?.paths ?? {})) {
      for (const [method, op] of Object.entries(methods)) if (op['x-session-change']) set.add(`${method.toUpperCase()} ${path}`);
    }
    return set;
  }, [spec]);

  const shown = useMemo(() => {
    if (!spec) return null;
    const paths = {};
    for (const [path, methods] of Object.entries(spec.paths)) {
      const kept = Object.fromEntries(Object.entries(methods).filter(([, op]) => auth === 'all' || op['x-auth'] === auth));
      if (Object.keys(kept).length) paths[path] = kept;
    }
    return { ...spec, servers: [{ url: API_BASE || '/', description: 'This NEXGO API (real data)' }], paths };
  }, [spec, auth]);

  const counts = useMemo(() => {
    const c = { all: 0, public: 0, seller: 0, admin: 0 };
    for (const methods of Object.values(spec?.paths ?? {})) for (const op of Object.values(methods)) { c.all += 1; c[op['x-auth']] = (c[op['x-auth']] ?? 0) + 1; }
    return c;
  }, [spec]);

  const requestInterceptor = (req) => {
    req.credentials = 'include';
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      const csrf = readCookie('nx_csrf');
      if (csrf) req.headers['x-csrf-token'] = csrf;
    }
    if (!allowRef.current && spec) {
      const url = new URL(req.url, window.location.origin);
      for (const key of sessionChanging) {
        const [m, template] = key.split(' ');
        const pattern = new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+')}$`);
        if (m === method && pattern.test(url.pathname)) {
          // Swagger UI shows a failed request; send it nowhere instead of changing the session.
          req.url = 'about:blank#blocked-session-change';
          break;
        }
      }
    }
    return req;
  };

  if (error) {
    return (
      <div style={{ padding: 24, border: '1px solid var(--line, #e3e8f0)', borderRadius: 12, background: '#fff' }}>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>API explorer unavailable</div>
        <div style={{ color: '#5b6b85', marginBottom: 14 }}>{error}</div>
        <Btn onClick={() => router.push('/admin/login')}>Go to admin sign-in</Btn>
      </div>
    );
  }
  if (!shown) return <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 24, color: '#5b6b85' }}><Spinner /> Loading the API reference…</div>;

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ padding: '12px 14px', borderRadius: 10, background: '#fff7e6', border: '1px solid #f3d58a', color: '#6b4b00', fontSize: 13, lineHeight: 1.5 }}>
        <b>Requests made here are real.</b> &ldquo;Try it out&rdquo; calls the live API with your admin session: changes to sellers, wallets, rates or
        shipments really happen and are audited under your name. Seller endpoints answer 401 to an admin session; use <i>View as seller</i> on a seller profile to try them.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        {['all', 'admin', 'seller', 'public'].map((k) => (
          <Btn key={k} small primary={auth === k} onClick={() => setAuth(k)}>
            {k === 'all' ? 'All' : AUTH_LABEL[k]} ({counts[k] ?? 0})
          </Btn>
        ))}
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: mobile ? 0 : 'auto', fontSize: 13, color: '#5b6b85' }}>
          <input type="checkbox" checked={allowSessionChange} onChange={(e) => { allowRef.current = e.target.checked; setAllowSessionChange(e.target.checked); }} />
          Allow calls that sign in / out ({sessionChanging.size} endpoints)
        </label>
      </div>
      <div className="nx-swagger" style={{ background: '#fff', borderRadius: 12, border: '1px solid var(--line, #e3e8f0)', overflow: 'hidden' }}>
        <SwaggerUI
          spec={shown}
          requestInterceptor={requestInterceptor}
          docExpansion="none"
          defaultModelsExpandDepth={-1}
          filter
          tryItOutEnabled={false}
          displayRequestDuration
          persistAuthorization={false}
        />
      </div>
    </div>
  );
}
