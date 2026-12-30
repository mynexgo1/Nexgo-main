// Shopify public-app readiness against a fake Shopify (SHOPIFY_TEST_BASE, development only):
//  - App Store launch URL (signed by Shopify) -> sign-in -> OAuth; unsigned launches are refused;
//  - the code exchange asks for an EXPIRING offline token (expiring=1, form-encoded) and keeps the refresh token;
//  - tokens refresh before they expire, the rotated refresh token is the one used next, and parallel use never sends a stale one;
//  - webhooks signed with the previous app's secret still count during an app switch; a refused refresh asks for reconnection.
// Run through the runner: npm run test:e2e shopify
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
const NEW_SECRET = 'new-app-secret-0123456789'; const OLD_SECRET = 'old-app-secret-0123456789';
const SHOP = 'nx-test-store.myshopify.com';
const db = new pg.Client({ connectionString: (process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd') }); await db.connect();
const out = []; const T = (n, ok, d = '') => out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : ''));

// ---- fake Shopify: token endpoint (code + refresh grant with rotation) and a minimal Admin GraphQL
const fake = { codeForms: [], refreshes: 0, staleRefreshes: 0, refuse: false, current: null, n: 1, tokensSeen: [], life: 60, cc: 0, ccLife: 86399, ccRefuse: false, noOrders: new Set(), orders: [] };
// The seller's own Dev Dashboard app (client credentials grant): one good pair, and a client id from another Shopify organisation.
const OWN = { id: 'own-client-id-0123456789abcdef', secret: 'own-app-secret-0123456789abcdef', shop: 'own-app-store.myshopify.com' };
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });
const server = http.createServer(async (req, res) => {
  const body = await readBody(req); const send = (code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
  if (req.method === 'POST' && req.url === '/admin/oauth/access_token') {
    const form = Object.fromEntries(new URLSearchParams(body)); form.contentType = req.headers['content-type'];
    const issue = () => { fake.n += 1; fake.current = `rt-${fake.n}`; return send(200, { access_token: `at-${fake.n}`, scope: 'read_orders', expires_in: fake.life, refresh_token: fake.current, refresh_token_expires_in: 7776000 }); };
    if (form.code) { fake.codeForms.push(form); return issue(); }
    if (form.grant_type === 'client_credentials') {
      if (form.client_id === 'other-org-client-id-0123456') return send(400, { error: 'shop_not_permitted', error_description: 'Client credentials cannot be performed on this shop.' });
      if (fake.ccRefuse || form.client_id !== OWN.id || form.client_secret !== OWN.secret) return send(400, { error: 'application_cannot_be_found', error_description: 'Application not found' });
      fake.cc += 1; return send(200, { access_token: `cc-${fake.cc}`, scope: 'read_orders,write_orders', expires_in: fake.ccLife });
    }
    if (form.grant_type === 'refresh_token') {
      fake.refreshes += 1;
      if (fake.refuse) return send(401, { error: 'invalid_request', error_description: 'This request requires an active refresh_token' });
      if (form.refresh_token !== fake.current) { fake.staleRefreshes += 1; return send(401, { error: 'invalid_request' }); }
      return issue();
    }
    return send(400, {});
  }
  if (req.method === 'POST' && req.url.includes('/graphql.json')) {
    fake.tokensSeen.push(req.headers['x-shopify-access-token']);
    if (body.includes('webhookSubscriptionCreate')) return send(200, { data: { webhookSubscriptionCreate: { userErrors: [] } } });
    if (fake.noOrders.has(req.headers['x-shopify-access-token'])) return send(200, { errors: [{ message: 'Access denied for orders field. Required access: `read_orders` access scope.' }] });
    return send(200, { data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: fake.orders } } });
  }
  send(404, {});
}).listen(4566);

// ---- a browser-like client that does NOT follow redirects (they go to Shopify / the frontend)
const client = () => { let jar = '', csrf = ''; return async (m, p, b, extra = {}) => { const r = await fetch(API + p, { method: m, redirect: 'manual', headers: { ...(b ? { 'content-type': 'application/json' } : {}), ...(jar ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}), ...extra }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.getSetCookie?.() ?? []; if (sc.length) { const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2))); for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; } jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || ''); } let j = null; try { j = await r.json(); } catch { /* redirect or empty */ } return { s: r.status, j, loc: r.headers.get('location') || '' }; }; };
const signQuery = (q, secret = NEW_SECRET) => { const msg = Object.keys(q).sort().map((k) => `${k}=${q[k]}`).join('&'); return new URLSearchParams({ ...q, hmac: createHmac('sha256', secret).update(msg).digest('hex') }).toString(); };
const launchQuery = (secret) => signQuery({ host: 'YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvbngtdGVzdA', shop: SHOP, timestamp: String(Math.floor(Date.now() / 1000)) }, secret);

// 1. App Store launch
const anon = client();
let r = await anon('GET', `/v1/channels/shopify/launch?${launchQuery(OLD_SECRET)}`);
T('A launch not signed by the current app is refused', r.s === 302 && /shopify=error/.test(r.loc), r.loc);
r = await anon('GET', `/v1/channels/shopify/launch?${launchQuery()}`);
T('A signed launch without a NEXGO session goes to sign-in, carrying the shop', r.s === 302 && r.loc.endsWith(`/login?shopify_install=${encodeURIComponent(SHOP)}`), r.loc);

const seller = client(); const email = `shop${Date.now()}@example.com`;
await seller('POST', '/v1/auth/signup', { fullName: 'Shop Tester', email, password: 'Str0ng-Passw0rd!x', businessName: 'Shop Co', legalName: 'Shop Co', phone: '9876543210' });
await seller('POST', '/v1/seller/agreement', {});
r = await seller('GET', `/v1/channels/shopify/launch?${launchQuery()}`);
T('A signed launch with a session goes straight to the connection', r.s === 302 && r.loc === `/v1/channels/shopify/install?shop=${encodeURIComponent(SHOP)}`, r.loc);

// 2. OAuth with an expiring token
r = await seller('GET', `/v1/channels/shopify/install?shop=${SHOP}`);
const auth = r.loc ? new URL(r.loc) : null;
T('Install sends the merchant to Shopify with the current app id', r.s === 302 && auth?.host === SHOP && auth.searchParams.get('client_id') === 'new-app-id', r.loc.slice(0, 120));
r = await seller('GET', `/v1/channels/shopify/callback?${signQuery({ code: 'code-123', shop: SHOP, state: auth.searchParams.get('state'), timestamp: String(Math.floor(Date.now() / 1000)) })}`);
T('The callback connects the store', r.s === 302 && /shopify=connected/.test(r.loc), r.loc);
const form = fake.codeForms[0] || {};
T('The code exchange asks for an expiring token, form-encoded', form.expiring === '1' && /x-www-form-urlencoded/.test(form.contentType) && form.client_id === 'new-app-id', JSON.stringify({ expiring: form.expiring, type: form.contentType }));
const ch = (await db.query("SELECT id, state::text AS state FROM channel_connections WHERE provider='shopify' AND store_url=$1", [`https://${SHOP}`])).rows[0];
T('The store row is connected', ch?.state === 'connected', JSON.stringify(ch));

// 3. refresh before expiry, with rotation (the fake's tokens live 60 s, inside the 5-minute early window, so every use refreshes)
let before = fake.refreshes;
r = await seller('POST', `/v1/channels/${ch.id}/sync`, {});
T('Sync works, refreshing the soon-to-expire token first and calling Shopify with the new one', r.s === 200 && fake.refreshes > before && fake.tokensSeen.at(-1) === `at-${fake.n}`, `${r.s} refreshes ${before}->${fake.refreshes} token=${fake.tokensSeen.at(-1)} newest=at-${fake.n}`);
await Promise.all([1, 2, 3, 4].map(() => seller('POST', `/v1/channels/${ch.id}/sync`, {})));
T('Each refresh used the latest rotated refresh token, also with 4 syncs in parallel', fake.staleRefreshes === 0 && fake.tokensSeen.at(-1) === `at-${fake.n}`, `stale=${fake.staleRefreshes}`);

// 4. webhooks from the previous app still verify during the switch
const hook = (secret) => { const raw = JSON.stringify({ shop_domain: SHOP, orders_requested: [], data_request: { id: 1 } }); return fetch(`${API}/v1/webhooks/shopify/customers-data-request`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': createHmac('sha256', secret).update(raw).digest('base64'), 'x-shopify-shop-domain': SHOP }, body: raw }).then((x) => x.status); };
T('A webhook signed by the new app is accepted', (await hook(NEW_SECRET)) === 200);
T('A webhook signed by the previous app is accepted during the switch', (await hook(OLD_SECRET)) === 200);
T('A webhook with any other signature is refused', (await hook('not-the-secret')) === 401);

// 5. Shopify refuses the refresh token: the store asks to be reconnected, nothing crashes
fake.refuse = true;
r = await seller('POST', `/v1/channels/${ch.id}/sync`, {});
const after = (await db.query('SELECT state::text AS state, last_error FROM channel_connections WHERE id=$1', [ch.id])).rows[0];
T('A refused refresh marks the store for reconnection', after.state === 'error' && /Reconnect/.test(after.last_error || ''), JSON.stringify(after));

// 6. "Connect with your own app keys" (seller's own Dev Dashboard app, client credentials grant)
const own = client(); const ownEmail = `own${Date.now()}@example.com`;
await own('POST', '/v1/auth/signup', { fullName: 'Own App', email: ownEmail, password: 'Str0ng-Passw0rd!x', businessName: 'Own Co', legalName: 'Own Co', phone: '9876543211' });
await own('POST', '/v1/seller/agreement', {});
r = await own('POST', '/v1/channels/shopify/connect-keys', { shop: OWN.shop, clientId: OWN.id, clientSecret: 'wrong-secret-0123456789abcdef' });
T('Wrong keys are refused with a plain reason and nothing is saved', r.s === 422 && /Client ID \/ Client secret/.test(r.j?.message || '') && !(await db.query("SELECT 1 FROM channel_connections WHERE store_url=$1", [`https://${OWN.shop}`])).rowCount, JSON.stringify(r.j));
r = await own('POST', '/v1/channels/shopify/connect-keys', { shop: OWN.shop, clientId: 'other-org-client-id-0123456', clientSecret: OWN.secret });
T('An app from another Shopify organisation gets the organisation explanation', r.s === 422 && /same Shopify organisation/.test(r.j?.message || ''), JSON.stringify(r.j));
r = await own('POST', '/v1/channels/shopify/connect-keys', { shop: 'www.my-brand.com', clientId: OWN.id, clientSecret: OWN.secret });
T('A custom domain is refused (needs the .myshopify.com address)', r.s === 422 && /myshopify\.com/.test(r.j?.message || ''), JSON.stringify(r.j));
fake.noOrders.add(`cc-${fake.cc + 1}`);
r = await own('POST', '/v1/channels/shopify/connect-keys', { shop: OWN.shop, clientId: OWN.id, clientSecret: OWN.secret });
T('An app without the order scopes is refused with the scopes to add', r.s === 422 && /read_orders/.test(r.j?.message || ''), JSON.stringify(r.j));
r = await own('POST', '/v1/channels/shopify/connect-keys', { shop: `https://${OWN.shop}/admin`, clientId: OWN.id, clientSecret: OWN.secret });
const ownRow = (await db.query("SELECT id, state::text AS state, encrypted_credentials FROM channel_connections WHERE store_url=$1", [`https://${OWN.shop}`])).rows[0];
T('Good keys connect the store (pasted URL normalised)', r.s === 201 && ownRow?.state === 'connected', JSON.stringify([r.s, r.j, ownRow?.state]));
T('The client secret is not stored in plain text', ownRow && !ownRow.encrypted_credentials.toString('latin1').includes(OWN.secret));
T('Connecting audits who connected and how', (await db.query("SELECT count(*)::int AS n FROM audit_events WHERE action='channel.shopify_connected' AND target_id=$1 AND metadata->>'via'='own_app'", [ownRow?.id])).rows[0].n === 1);
const ownHook = (secret) => { const raw = JSON.stringify({ id: 99, admin_graphql_api_id: 'gid://shopify/Order/99' }); return fetch(`${API}/v1/webhooks/shopify`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': createHmac('sha256', secret).update(raw).digest('base64'), 'x-shopify-shop-domain': OWN.shop, 'x-shopify-topic': 'app/uninstalled' }, body: raw }).then((x) => x.status); };
T("A webhook signed with the seller's own app secret is refused when the signature is wrong", (await ownHook('not-the-secret-0123456789')) === 401);
T("A webhook signed with NEXGO's app secret for that shop is still accepted (shared path)", (await ownHook(NEW_SECRET)) === 200);
// re-connect (the uninstall above disconnected it), then expiry: a token inside the 5-minute window is renewed with the same keys
fake.ccLife = 60;
r = await own('POST', '/v1/channels/shopify/connect-keys', { shop: OWN.shop, clientId: OWN.id, clientSecret: OWN.secret });
ownRow.id = (await db.query("SELECT id FROM channel_connections WHERE store_url=$1", [`https://${OWN.shop}`])).rows[0].id; // a disconnected row is replaced on reconnect
// A Shopify order (no box size, no weight, like real stores) lands in Track > Ready to ship, complete
await own('POST', '/v1/warehouses', { name: 'Main', warehouseType: 'primary', contactName: 'Owner', phone: '9876543210', addressLine1: '5 Test Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' });
const money = (a) => ({ shopMoney: { amount: String(a) } });
fake.orders = [{ id: 'gid://shopify/Order/5551', legacyResourceId: '5551', name: '#5551', currencyCode: 'INR', displayFinancialStatus: 'PENDING', displayFulfillmentStatus: 'UNFULFILLED', paymentGatewayNames: ['Cash on Delivery (COD)'], totalWeight: 0, totalPriceSet: money(350), totalOutstandingSet: money(350), totalShippingPriceSet: money(0), totalDiscountsSet: money(0), totalTaxSet: money(0), shippingAddress: { name: 'Shop Buyer', phone: '9876543210', zip: '400002', address1: '12 Road', city: 'Mumbai', province: 'Maharashtra', countryCodeV2: 'IN' }, lineItems: { nodes: [{ sku: 'S1', title: 'Phone case', quantity: 1, requiresShipping: true, originalUnitPriceSet: money(350) }] } }];
const ccBefore = fake.cc;
r = await own('POST', `/v1/channels/${ownRow.id}/sync`, {});
fake.orders = [];
const imp = (await db.query("SELECT o.state::text AS state, o.total_weight_g AS w, o.package_length_mm AS l, o.package_width_mm AS b, o.package_height_mm AS h, o.cod_amount_paise AS cod FROM orders o WHERE o.channel = 'shopify' AND o.external_reference = '5551'")).rows[0];
const trackRow = (await own('GET', '/v1/shipments/list?tab=ready&pageSize=50')).j;
T('A Shopify order with no box size or weight gets the default box and 250 g and shows in Ready to ship', imp?.w === 250 && imp.l === 100 && imp.b === 100 && imp.h === 50 && imp.cod === 35000 && JSON.stringify(trackRow).includes('#5551'), JSON.stringify([imp, JSON.stringify(trackRow).slice(0, 300)]));
// One without a pincode, city, state and address is listed there too, marked to fix; once corrected it is complete. Nothing is booked by that.
fake.orders = [{ id: 'gid://shopify/Order/5552', legacyResourceId: '5552', name: '#5552', currencyCode: 'INR', displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', paymentGatewayNames: ['razorpay'], totalWeight: 0, totalPriceSet: money(350), totalOutstandingSet: money(0), totalShippingPriceSet: money(0), totalDiscountsSet: money(0), totalTaxSet: money(0), shippingAddress: { name: 'Asha Rao', phone: '9812345678', countryCodeV2: 'IN' }, lineItems: { nodes: [{ title: 'Cap', sku: 'C1', quantity: 1, requiresShipping: true, originalUnitPriceSet: money(350) }] } }];
const incompleteSync = await own('POST', `/v1/channels/${ownRow.id}/sync`, {}); fake.orders = [];
const incomplete = async () => (await own('GET', '/v1/shipments/list?tab=ready&pageSize=50&page=1')).j.items.find((x) => x.order_number === '#5552');
const toFix = await incomplete();
T('A Shopify order without an address shows in Ready to ship with everything that is missing', toFix?.state === 'failed' && ['address', 'pincode', 'city', 'state'].every((w) => toFix.missing.some((m) => m.includes(w))) && toFix.missing.length === 4, JSON.stringify([incompleteSync.j, toFix?.state, toFix?.missing]));
const patched = await own('PATCH', `/v1/orders/${toFix?.id}/details`, { customer: { fullName: 'Asha Rao', phone: '9812345678', addressLine1: '12 MG Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, paymentMode: 'prepaid', codAmountPaise: 0, package: { weightG: 250, lengthMm: 100, widthMm: 100, heightMm: 50 } });
const corrected = await incomplete();
T('...and once corrected and saved it is ready to book, with nothing booked yet', patched.s === 200 && corrected?.state === 'ready' && !corrected.missing && !corrected.assignment, JSON.stringify([patched.s, patched.j?.error, corrected?.state, corrected?.assignment]));
T('Sync renews the 24-hour token with the stored keys and calls Shopify with the new one', r.s === 200 && fake.cc > ccBefore && fake.tokensSeen.at(-1) === `cc-${fake.cc}`, `${r.s} ${JSON.stringify(r.j)} cc ${ccBefore}->${fake.cc} seen=${fake.tokensSeen.at(-1)}`);
T("A webhook signed with the seller's own app secret is accepted", (await ownHook(OWN.secret)) === 200);
const gone = (await db.query('SELECT state::text AS state FROM channel_connections WHERE id=$1', [ownRow.id])).rows[0];
T('...and app/uninstalled from that app disconnects the store', gone.state === 'disconnected', JSON.stringify(gone));
r = await own('POST', '/v1/channels/shopify/connect-keys', { shop: OWN.shop, clientId: OWN.id, clientSecret: OWN.secret });
ownRow.id = (await db.query("SELECT id FROM channel_connections WHERE store_url=$1", [`https://${OWN.shop}`])).rows[0].id;
fake.ccRefuse = true;
r = await own('POST', `/v1/channels/${ownRow.id}/sync`, {});
const refused = (await db.query('SELECT state::text AS state, last_error FROM channel_connections WHERE id=$1', [ownRow.id])).rows[0];
T('If Shopify stops accepting the keys, the store asks to be connected again', refused.state === 'error' && /connect the store again/i.test(refused.last_error || ''), JSON.stringify(refused));
fake.ccRefuse = false;
r = await seller('POST', '/v1/channels/shopify/connect-keys', { shop: OWN.shop, clientId: OWN.id, clientSecret: OWN.secret });
T('Another NEXGO account cannot connect a store that is already connected', r.s === 409, JSON.stringify([r.s, r.j]));

console.log(out.join('\n'));
console.log(`\n${out.filter((x) => x.startsWith('PASS')).length}/${out.length} passed`);
server.close(); await db.end();
process.exit(out.some((x) => x.startsWith('FAIL')) ? 1 : 0);
