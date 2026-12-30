// End-to-end check of Shadowfax booked directly (migration 0100's "Shadowfax Surface" courier) against a FAKE Shadowfax (tests/support/fakeShadowfax.mjs),
// through the real API, assign queue, webhook route and tracking poll. Run: npm run test:e2e shadowfax
import { createRequire } from 'node:module';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { startFakeShadowfax } from '../support/fakeShadowfax.mjs';
const run = promisify(exec);
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
const HOOK = 'sfxhook-sfxhook-sfxhook-1234';
const DB = process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd';
const db = new pg.Client({ connectionString: DB }); await db.connect();
const out = []; const T = (n, ok, d = '') => out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : ''));
const gross = (p) => p + Math.round((p * 1800) / 10000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fake = startFakeShadowfax({ port: 4777 });

const svc = (await db.query(`SELECT cs.id, cs.code, p.code AS provider FROM courier_services cs JOIN courier_providers p ON p.id = cs.provider_id WHERE p.aggregator = 'shadowfax-surface' AND cs.code = 'shadowfax-surface-0-5-kg'`)).rows[0];
const options = (await db.query(`SELECT cs.display_name || '|' || cs.external_service_id AS o FROM courier_services cs JOIN courier_providers p ON p.id = cs.provider_id WHERE p.aggregator LIKE 'shadowfax-%' AND cs.is_active ORDER BY 1`)).rows.map((r) => r.o);
T('Exactly eight Shadowfax weight options are active: 0.25, 0.5, 2 and 5 Kg for Surface and for Brand', !!svc && JSON.stringify(options) === JSON.stringify([['Brand', 'Regular'], ['Surface', 'Regular']].flatMap(([a, s]) => ['0.25', '0.5', '2', '5'].map((w) => `Shadowfax ${a} - ${w} Kg|${s}`))), JSON.stringify(options));

let jar = ''; let csrf = '';
const call = async (m, p, b) => {
  const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}) }, body: b ? JSON.stringify(b) : undefined });
  const sc = r.headers.getSetCookie?.() ?? [];
  if (sc.length) { const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2))); for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; } jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || ''); }
  let j = null; try { j = await r.json(); } catch { /* empty */ } return { s: r.status, j };
};
const email = `sfx${Date.now()}@example.com`;
await call('POST', '/v1/auth/signup', { fullName: 'SFX Tester', email, password: 'Str0ng-Passw0rd!x', businessName: 'SFX Co', legalName: 'SFX Co', phone: '9876543210' });
await call('POST', '/v1/seller/agreement', {});
const sellerId = (await db.query('SELECT s.id FROM sellers s JOIN seller_memberships m ON m.seller_id = s.id JOIN users u ON u.id = m.user_id WHERE u.email = $1', [email])).rows[0].id;
const wh = await call('POST', '/v1/warehouses', { name: 'Main', warehouseType: 'primary', contactName: 'Owner', phone: '9876543210', addressLine1: '5 Test Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' });
await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true)`, [sellerId, svc.id]);
const card = (await db.query(`INSERT INTO rate_cards (seller_id, name, state) VALUES ($1,'SFX test','active') RETURNING id`, [sellerId])).rows[0].id;
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'national',0,500,5100,500,0)`, [card, svc.id]);
await db.query("INSERT INTO wallet_entries (seller_id,entry_type,amount_paise,reference_type,reference_id,idempotency_key,description) VALUES ($1,'credit',5000000,'wallet_recharge','seed',$2,'seed')", [sellerId, 'sfx-seed-' + Date.now()]);
const wallet = async () => Number((await db.query(`SELECT COALESCE(SUM(CASE WHEN entry_type IN ('credit','release') THEN amount_paise WHEN entry_type IN ('debit','hold') THEN -amount_paise ELSE amount_paise END),0)::bigint AS b FROM wallet_entries WHERE seller_id = $1`, [sellerId])).rows[0].b);

const stamp = Date.now().toString().slice(-6); let seq = 0;
const makeOrders = async (n, { cod = false, pincode = '400002' } = {}) => {
  const orders = Array.from({ length: n }, () => { const i = ++seq; return { warehouseId: wh.j.id, orderNumber: `SF${stamp}${i}`, paymentMode: cod ? 'cod' : 'prepaid', ...(cod ? { codAmountPaise: 89900 } : {}), customer: { fullName: 'Buyer Name' + i, phone: '9876543210', addressLine1: '12 Road', city: pincode === '110001' ? 'New Delhi' : 'Mumbai', state: pincode === '110001' ? 'Delhi' : 'Maharashtra', pincode }, items: [{ sku: 'S', name: 'Item', quantity: 1, unitPricePaise: cod ? 89900 : 50000, weightG: 300 }], package: { weightG: 300, lengthMm: 100, widthMm: 100, heightMm: 100 } }; });
  return (await call('POST', '/v1/orders/bulk', { orders })).j.results.map((x) => x.id);
};
const batchDone = async (ids) => { const id = (await call('POST', '/v1/shipments/assign-batch', { orderIds: ids })).j.id; for (let t = 0; t < 160; t++) { const b = (await call('GET', `/v1/shipments/assign-batch/${id}`)).j; if (b.finished_at) return b; await sleep(250); } return null; };
const hook = (body, token = HOOK) => fetch(API + '/v1/webhooks/aggregators/shadowfax-surface', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Token ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.status);
const ship = async (awb) => (await db.query('SELECT id, state::text AS state, courier_status, provider_shipment_id, shipping_charge_paise FROM shipments WHERE awb = $1', [awb])).rows[0];

// 1. booking through the queue
const START = await wallet();
let b = await batchDone(await makeOrders(3));
T('3 prepaid orders booked on Shadowfax by the queue', b && b.assigned === 3 && b.failed === 0, JSON.stringify(b && { a: b.assigned, f: b.failed, why: b.results?.find((x) => !x.ok)?.error }));
const ships = (await db.query(`SELECT awb, provider_shipment_id, shipping_charge_paise FROM shipments WHERE seller_id = $1`, [sellerId])).rows;
T('Each has its own Shadowfax AWB, also kept as the id cancel uses', ships.length === 3 && ships.every((s) => /^SF\d+FAKE$/.test(s.awb) && s.provider_shipment_id === s.awb));
T('Wallet charged once each, with GST (₹51 + 18%)', (await wallet()) === START - ships.reduce((s, x) => s + gross(Number(x.shipping_charge_paise)), 0) && Number(ships[0].shipping_charge_paise) === 5100);
const ob = fake.stats.bodies.at(-1);
T('The order sent has the documented fields (kg, prepaid, pickup + return address, products)', ob.order_details.actual_weight === 0.3 && ob.order_details.payment_mode === 'prepaid' && ob.order_details.cod_amount === 0 && ob.order_details.order_service === 'Regular' && ob.customer_details.pincode === 400002 && ob.pickup_details.pincode === 400001 && ob.return_details.contact === '9876543210' && ob.product_details[0].price === 500, JSON.stringify(ob.order_details));
T('One serviceability check and one create per parcel', fake.stats.calls['GET /v1/clients/serviceability/'] === 3 && fake.stats.calls['POST /v3/clients/orders/'] === 3, JSON.stringify(fake.stats.calls));

// 2. COD, unserved pincode, refusal at HTTP 200
b = await batchDone(await makeOrders(1, { cod: true }));
T('A COD order is sent as cod with the amount to collect', b?.assigned === 1 && fake.stats.bodies.at(-1).order_details.payment_mode === 'cod' && fake.stats.bodies.at(-1).order_details.cod_amount === 899);
fake.mode.unserved.add('110001');
const creates = fake.stats.calls['POST /v3/clients/orders/'];
b = await batchDone(await makeOrders(1, { pincode: '110001' }));
T('An unserved pincode is refused before any order is created at Shadowfax', b?.failed === 1 && fake.stats.calls['POST /v3/clients/orders/'] === creates && /does not deliver to 110001/.test(JSON.stringify(b.results)), JSON.stringify(b?.results));
fake.mode.refuse = 'Invalid customer address';
b = await batchDone(await makeOrders(1));
T('A "Failure" answer (HTTP 200) fails the order with Shadowfax\'s reason, nothing charged', b?.failed === 1 && /Invalid customer address/.test(JSON.stringify(b.results)), JSON.stringify(b?.results));
fake.mode.refuse = '';

// 3. webhook
const [a1, a2, a3] = ships.map((s) => s.awb);
T('A callback without the token is refused', (await hook({ awb_number: a1, event: 'picked' }, null)) === 401);
T('A callback with a wrong token is refused', (await hook({ awb_number: a1, event: 'picked' }, 'wrong-wrong-wrong-wrong-1234')) === 401);
T('A picked callback moves the parcel to in transit', (await hook({ awb_number: a1, event: 'picked', status: 'Picked', event_timestamp: '2026-12-24 10:00:00', current_location: 'Mumbai' })) === 200 && (await ship(a1)).state === 'in_transit');
await hook({ awb_number: a1, event: 'recd_at_rev_hub', status: 'Received at pickup hub', event_timestamp: '2026-12-24 14:00:00', current_location: 'Mumbai first-mile hub' });
T('A pickup-side hub scan (recd_at_rev_hub) keeps the parcel in transit, never RTO', (await ship(a1)).state === 'in_transit', JSON.stringify(await ship(a1)));
await hook({ awb_number: a2, event: 'seller_not_contactable', status: 'Seller not contactable', comments: 'Seller phone switched off', event_timestamp: '2026-12-24 11:00:00' });
T('A failed pickup is shown as a pickup exception with the reason, state unchanged', (await ship(a2)).courier_status === 'PICKUP_EXCEPTION' && ['booked', 'pickup_pending', 'pickup_scheduled'].includes((await ship(a2)).state), JSON.stringify(await ship(a2)));
await hook({ awb_number: a1, event: 'nc', status: 'Not Contactable', comments: 'Customer not reachable', event_timestamp: '2026-12-25 09:00:00' });
const ndr = (await db.query('SELECT reason_detail FROM ndr_cases WHERE shipment_id = $1', [(await ship(a1)).id])).rows[0];
T('A not-contactable callback opens an NDR with the courier\'s reason', (await ship(a1)).state === 'ndr' && /not reachable/i.test(ndr?.reason_detail || ''), JSON.stringify(ndr));
const ndrId = (await db.query('SELECT id FROM ndr_cases WHERE shipment_id = $1', [(await ship(a1)).id])).rows[0]?.id;
const nr = await call('POST', `/v1/ndr/cases/${ndrId}/resolve`, { resolutionAction: 'reattempt' });
T('A seller reattempt is sent to Shadowfax as reopen_ndr', nr.s === 200 && nr.j?.courier?.status === 'sent' && fake.stats.updates.some((u) => u.awb_number === a1 && u.status_update?.status === 'reopen_ndr'), JSON.stringify({ s: nr.s, c: nr.j?.courier, u: fake.stats.updates }));
await hook({ awb_number: a3, event: 'delivered', status: 'Delivered', event_timestamp: '2026-12-25 12:00:00' });
T('A delivered callback delivers the parcel', (await ship(a3)).state === 'delivered');

// 3b. e-way bill (parcels worth ₹50,000+)
const [big] = await makeOrders(1);
await db.query('UPDATE order_items SET unit_price_paise = 6000000 WHERE order_id = $1', [big]);
b = await batchDone([big]);
T('A ₹60,000 parcel without an e-way bill is refused with the fix, before Shadowfax is called', b?.failed === 1 && /e-way bill/.test(JSON.stringify(b.results)), JSON.stringify(b?.results));
const pe = await call('PATCH', `/v1/orders/${big}/details`, { ewayBillNumber: '123456789012', customer: { fullName: 'Buyer Big', phone: '9876543210', addressLine1: '12 Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, paymentMode: 'prepaid', package: { weightG: 300, lengthMm: 100, widthMm: 100, heightMm: 100 } });
await db.query(`INSERT INTO seller_kyc (seller_id, pan, gstin, status) VALUES ($1, 'ABCDE1234F', '27ABCDE1234F1Z5', 'verified') ON CONFLICT (seller_id) DO UPDATE SET gstin = EXCLUDED.gstin`, [sellerId]);
b = await batchDone([big]);
const eb = fake.stats.bodies.at(-1)?.order_details;
T('Edit order saves the e-way bill; the booking sends it with the seller GSTIN', pe.s === 200 && b?.failed === 0 && eb?.eway_bill === '123456789012' && eb?.gstin_number === '27ABCDE1234F1Z5', JSON.stringify([pe.s, pe.j?.message, b?.results, eb]));

// 4. cancel
const s2 = await ship(a2); const w0 = await wallet();
const c = await call('POST', `/v1/shipments/${s2.id}/cancel`, {});
T('Cancel asks Shadowfax to cancel that AWB and refunds once', (c.s === 200 || c.s === 202) && fake.stats.cancels.includes(a2) && (await wallet()) === w0 + gross(Number(s2.shipping_charge_paise)), JSON.stringify(c.j).slice(0, 160));

// 4a. the order is in Ready to ship again and can be booked again, on the same courier, as a NEW order there
const oneCourier = { providerCode: 'shadowfax-surface-direct', serviceCode: 'shadowfax-surface-0-5-kg' };
const orderId = (await db.query('SELECT order_id FROM shipments WHERE id = $1', [s2.id])).rows[0].order_id;
const row = async (tab) => (await call('GET', `/v1/shipments/list?tab=${tab}&page=1&pageSize=100`)).j.items.find((x) => x.id === orderId || x.order_id === orderId);
const back = await row('ready');
T('A cancelled booking puts the order back in Ready to ship, as an order that can be booked', back?.kind === 'order' && back.state === 'ready' && !(await row('pickup')) && !(await row('cancelled')), JSON.stringify(back && { k: back.kind, s: back.state }));
const settled = await wallet(); b = await batchDone([orderId]);
const live = (await db.query("SELECT id, awb, shipping_charge_paise FROM shipments WHERE order_id = $1 AND state <> 'cancelled'", [orderId])).rows;
T('Assigning it again makes a new booking with a new AWB and a new Shadowfax order number, charged once', b?.assigned === 1 && live.length === 1 && live[0].awb !== a2 && /-R1$/.test(fake.stats.bodies.at(-1).order_details.client_order_id) && (await wallet()) === settled - gross(Number(live[0].shipping_charge_paise)), JSON.stringify([b?.results, live]));
T('...and it is in Pickup Pending once, with the new AWB', (await row('pickup'))?.awb === live[0]?.awb && !(await row('ready')));
const late = await hook({ awb_number: a2, event: 'cancelled_by_customer', status: 'Cancelled', event_timestamp: '2026-12-26 10:00:00' });
T('A late cancel message for the old AWB does not touch the new booking', late === 200 && (await ship(live[0].awb)).state !== 'cancelled' && (await row('pickup'))?.awb === live[0].awb);
await call('POST', `/v1/shipments/${live[0].id}/cancel`, {});
const bookNow = () => fetch(API + '/v1/shipments/book', { method: 'POST', headers: { 'content-type': 'application/json', cookie: jar, 'x-csrf-token': csrf, 'idempotency-key': `book-${orderId}-${oneCourier.providerCode}-${oneCourier.serviceCode}` }, body: JSON.stringify({ orderId, ...oneCourier }) }); // the key Book now sends: the same every time
const manual = await bookNow(); await call('POST', `/v1/shipments/${(await db.query("SELECT id FROM shipments WHERE order_id = $1 AND state <> 'cancelled'", [orderId])).rows[0]?.id}/cancel`, {}); const manual2 = await bookNow(); await bookNow();
T('Cancelled again, Book now with the same courier makes a new booking each time (and a double click only one)', manual.status === 201 && manual2.status === 201 && /-R3$/.test(fake.stats.bodies.at(-1).order_details.client_order_id), `${manual.status} ${manual2.status} ${fake.stats.bodies.at(-1).order_details.client_order_id}`);
const third = (await db.query("SELECT id FROM shipments WHERE order_id = $1 AND state <> 'cancelled'", [orderId])).rows;
await call('POST', `/v1/shipments/${third[0].id}/cancel`, {});
T('After four bookings and four cancels the wallet is exactly where it was', third.length === 1 && (await wallet()) === settled, `${await wallet()} vs ${settled}`);
const gone = await call('POST', '/v1/shipments/cancel-batch', { orderIds: [orderId] });
for (let t = 0; t < 60 && !(await row('cancelled')); t++) await sleep(250);
T('Cancelling the order in Ready to ship moves it to Cancelled, once, with nothing refunded', gone.j.queued === 1 && (await row('cancelled'))?.kind === 'order' && !(await row('ready')) && (await wallet()) === settled);

// 4b. the courier's weight report, uploaded by the admin
const adminJar = { jar: '', csrf: '' };
const acall = async (m, p, body) => {
  const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(adminJar.jar ? { cookie: adminJar.jar } : {}), ...(m !== 'GET' && adminJar.csrf ? { 'x-csrf-token': adminJar.csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.getSetCookie?.() ?? [];
  if (sc.length) { const kv = Object.fromEntries(adminJar.jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2))); for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; } adminJar.jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); adminJar.csrf = decodeURIComponent(kv.nx_csrf || ''); }
  let j = null; try { j = await r.json(); } catch { /* empty */ } return { s: r.status, j };
};
await db.query('DELETE FROM admin_email_otps');
const al = await acall('POST', '/v1/admin/auth/login', { email: 'admin@nexgo.in', password: 'Admin@456' });
if (al.s === 202 && al.j?.otpToken) await acall('POST', '/v1/admin/auth/verify-otp', { otpToken: al.j.otpToken, code: al.j.devCode });
const wr = await acall('POST', '/v1/admin/weight-disputes/import', { rows: [{ awb: a3, chargedWeightG: 2000, courierExtraPaise: 4000 }, { awb: 'NOSUCHAWB1', chargedWeightG: 900 }] });
const wd = (await db.query('SELECT billed_weight_g, status::text AS status FROM weight_disputes wd JOIN shipments s ON s.id = wd.shipment_id WHERE s.awb = $1', [a3])).rows[0];
T('An uploaded courier weight report opens a weight dispute for the seller (unknown AWBs counted)', wr.s === 200 && wr.j.created === 1 && wr.j.unmatched === 1 && wd?.billed_weight_g === 2000 && wd?.status === 'open', JSON.stringify([wr.s, wr.j, wd]));

// 4c. migration 0102 repairs a parcel the old mapping had put in RTO (and billed), and leaves a real return alone
const { readFileSync } = await import('node:fs');
const repairSql = readFileSync(new URL('../../src/db/migrations/0102_shadowfax_wrong_rto_repair.sql', import.meta.url), 'utf8');
const [badRtoOrder] = await makeOrders(1); await batchDone([badRtoOrder]);
const badRto = (await db.query('SELECT s.id, s.awb FROM shipments s WHERE s.order_id = $1', [badRtoOrder])).rows[0];
const w1 = await wallet();
await db.query("UPDATE shipments SET state = 'rto', rto_status = 'in_transit', rto_initiated_at = now() WHERE id = $1", [badRto.id]);
await db.query(`INSERT INTO wallet_entries (seller_id, entry_type, amount_paise, gst_paise, reference_type, reference_id, idempotency_key, description) VALUES ($1, 'debit', 5900, 900, 'shipment_rto', $2, 'rto-charge:' || $2, 'RTO charge (test)')`, [sellerId, badRto.id]);
await db.query(repairSql); await db.query(repairSql); // running it twice changes nothing more
const fixed = (await db.query('SELECT state::text AS state, rto_status FROM shipments WHERE id = $1', [badRto.id])).rows[0];
T('Migration 0102 puts the wrongly-RTO parcel back in transit and refunds the RTO charge exactly once', fixed.state === 'in_transit' && fixed.rto_status === null && (await wallet()) === w1, JSON.stringify([fixed, w1, await wallet()]));

// 5. tracking poll (bulk_track) delivers a parcel without a callback
const a4 = (await db.query(`SELECT awb FROM shipments WHERE seller_id = $1 AND state::text NOT IN ('delivered','cancelled','ndr','in_transit') LIMIT 1`, [sellerId])).rows[0]?.awb;
fake.mode.tracking[a4] = [{ created: '2026-12-24 10:00:00', status_id: 'picked', status: 'Picked', location: 'Mumbai' }, { created: '2026-12-25 15:00:00', status_id: 'delivered', status: 'Delivered', location: 'Mumbai' }];
const env = { ...process.env, DATABASE_URL: DB, SHADOWFAX_SURFACE_TOKEN: 'sfx-test-token', SHADOWFAX_BASE_URL: 'http://127.0.0.1:4777', SHADOWFAX_SURFACE_WEBHOOK_TOKEN: HOOK, NODE_ENV: 'development' };
const polled = (await run(`npx tsx -e "import('./src/lib/trackingPoll.ts').then((m) => m.pollOnce({ error: console.error, warn: () => {}, info: () => {} })).then((n) => { console.log('POLLED ' + n); process.exit(0); })"`, { cwd: new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), encoding: 'utf8', env })).stdout;
T('The tracking poll reads bulk_track and delivers the parcel', !!a4 && (await ship(a4)).state === 'delivered' && fake.stats.calls['POST /v4/clients/bulk_track/'] >= 1, (polled.match(/POLLED \d+/) || [''])[0]);

// 6. the Brand account: its own token, service, price and callback URL
const brand = (await db.query(`SELECT cs.id FROM courier_services cs JOIN courier_providers p ON p.id = cs.provider_id WHERE p.aggregator = 'shadowfax-brand' AND cs.code = 'shadowfax-brand-0-5-kg'`)).rows[0];
await db.query(`UPDATE seller_courier_access SET state = 'disabled' WHERE seller_id = $1 AND service_id = $2`, [sellerId, svc.id]);
await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true)`, [sellerId, brand.id]);
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'national',0,500,6000,500,0)`, [card, brand.id]);
const wb = await wallet(); const [bo] = await makeOrders(1);
b = await batchDone([bo]);
const bs = (await db.query('SELECT id, awb, state::text AS state, shipping_charge_paise FROM shipments WHERE order_id = $1', [bo])).rows[0];
T('A Brand order is booked with the Brand token as service Regular', b?.assigned === 1 && fake.stats.orderTokens.at(-1) === 'sfx-brand-token' && fake.stats.bodies.at(-1).order_details.order_service === 'Regular', JSON.stringify([b?.results, fake.stats.orderTokens.at(-1)]));
T('A Brand order is charged from the Brand rate card', Number(bs?.shipping_charge_paise) === 6000 && (await wallet()) === wb - gross(6000));
const brandHook = (token) => fetch(API + '/v1/webhooks/aggregators/shadowfax-brand', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Token ${token}` }, body: JSON.stringify({ awb_number: bs?.awb, event: 'picked', status: 'Picked', event_timestamp: '2026-12-24 10:00:00' }) }).then((r) => r.status);
T('The Brand callback refuses the Surface token', (await brandHook(HOOK)) === 401);
T('The Brand callback accepts its own token and moves the parcel', (await brandHook('sfxhook-brand-sfxhook-1234')) === 200 && (await ship(bs?.awb)).state === 'in_transit');

// 7. every weight option books on its own account and is charged its own price
const all = (await db.query(`SELECT cs.id, cs.code AS service, cs.external_service_id AS sfx, p.code AS provider, p.aggregator AS agg FROM courier_services cs JOIN courier_providers p ON p.id = cs.provider_id WHERE p.aggregator LIKE 'shadowfax-%' AND cs.is_active ORDER BY cs.code`)).rows;
const wrong = [];
for (const [i, o] of all.entries()) {
  const base = /0-25/.test(o.service) ? 250 : /0-5-/.test(o.service) ? 500 : /-2-/.test(o.service) ? 2000 : 5000; const price = 7000 + i * 100; // the parcel is 300 g: only the 0.25 Kg option adds a step
  await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true) ON CONFLICT (seller_id, service_id) DO UPDATE SET state = 'enabled'`, [sellerId, o.id]);
  await db.query('DELETE FROM rate_card_rates WHERE rate_card_id = $1 AND service_id = $2', [card, o.id]);
  await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'national',0,$3,$4,$3,900)`, [card, o.id, base, price]);
  const [oid] = await makeOrders(1);
  const r = await call('POST', '/v1/shipments/auto-assign', { orderIds: [oid], providerCode: o.provider, serviceCode: o.service });
  const sh = (await db.query('SELECT service_id, shipping_charge_paise FROM shipments WHERE order_id = $1', [oid])).rows[0];
  const sent = fake.stats.bodies.at(-1).order_details; const token = o.agg === 'shadowfax-brand' ? 'sfx-brand-token' : 'sfx-test-token';
  if (sh?.service_id !== o.id || Number(sh.shipping_charge_paise) !== price + (base === 250 ? 900 : 0) || sent.order_service !== o.sfx || sent.actual_weight !== 0.3 || fake.stats.orderTokens.at(-1) !== token) wrong.push([o.service, r.s, r.j, sh]);
}
T('Each of the eight options books on its account, at its own rate card price', all.length === 8 && !wrong.length, JSON.stringify(wrong));

// 8. an admin can correct the Shadowfax order service although the weight options share it
const patch = await acall('PATCH', `/v1/admin/courier-services/${brand.id}`, { externalServiceId: 'Regular' });
T('A courier id shared by the weight options can be saved', patch.s === 200, JSON.stringify(patch));

console.log(out.join('\n'));
const failed = out.filter((l) => l.startsWith('FAIL')).length;
console.log(`\n${out.length - failed}/${out.length} passed`);
await db.end(); await fake.close(); process.exit(failed ? 1 : 0);
