// End-to-end check of the Shiprocket aggregator against a FAKE Shiprocket (tests/support/fakeShiprocket.mjs), through the real API, queue and webhook route.
// Needs: Postgres on :5544 (throwaway) and the API on :4011 started with
//   SHIPROCKET_EMAIL=api@test.example SHIPROCKET_PASSWORD=pw SHIPROCKET_BASE_URL=http://127.0.0.1:4666 SHIPROCKET_WEBHOOK_TOKEN=srhook-srhook-srhook-1234
//   ASSIGN_PAUSE_RETRY_SECONDS=2 ASSIGN_PROBE_SECONDS=4 TRACKING_POLL_MINUTES=0 (no Lorrigo variables: Shiprocket is the only aggregator configured).
// Proves: booking through the queue (one login, one pickup location, one order / serviceability / AWB / pickup request per parcel), the right fields reach
// Shiprocket, wallet debits once, webhooks (wrong token refused; shipped / NDR / delivered / RTO move the state), cancel uses the Shiprocket ORDER id and
// refunds once, an empty Shiprocket wallet pauses the orders and a top-up books them by themselves, and the tracking poll updates a parcel.
// Run: node tests/e2e/shiprocket.mjs
import { createRequire } from 'node:module';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(exec); // async: the fake Shiprocket lives in THIS process and must keep answering while the poll runs
import { startFakeShiprocket } from '../support/fakeShiprocket.mjs';
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
const HOOK = 'srhook-srhook-srhook-1234';
const db = new pg.Client({ connectionString: (process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd') }); await db.connect();
const out = []; const T = (n, ok, d = '') => out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : ''));
const gross = (p) => p + Math.round((p * 1800) / 10000); // wallet debits carry 18% GST on top of the freight
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fake = startFakeShiprocket({ port: 4666, latencyMs: 100, courierIds: [10] });

// a Shiprocket-backed courier (an admin would add it with "+ Add courier")
const code = 'srtest-' + Date.now().toString(36);
const provider = (await db.query("INSERT INTO courier_providers (code, name, integration_state, supports_cod, aggregator) VALUES ($1,'Delhivery SR','live',true,'shiprocket') RETURNING id", [code])).rows[0].id;
const svc = (await db.query("INSERT INTO courier_services (provider_id, code, display_name, service_type, typical_delivery_days, max_delivery_days, external_service_id) VALUES ($1,$2,'Delhivery Surface','surface',3,6,'10') RETURNING id", [provider, code + '-surface'])).rows[0].id;

let jar = ''; let csrf = '';
const call = async (m, p, b, headers = {}) => {
  const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(jar && !headers.noCookie ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}), ...headers }, body: b ? JSON.stringify(b) : undefined });
  const sc = r.headers.getSetCookie?.() ?? [];
  if (sc.length) { const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2))); for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; } jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || ''); }
  let j = null; try { j = await r.json(); } catch { /* empty */ } return { s: r.status, j };
};
const email = `srt${Date.now()}@example.com`;
await call('POST', '/v1/auth/signup', { fullName: 'SR Tester', email, password: 'Str0ng-Passw0rd!x', businessName: 'SR Co', legalName: 'SR Co', phone: '9876543210' });
await call('POST', '/v1/seller/agreement', {});
const sellerId = (await db.query('SELECT s.id FROM sellers s JOIN seller_memberships m ON m.seller_id = s.id JOIN users u ON u.id = m.user_id WHERE u.email = $1', [email])).rows[0].id;
const wh = await call('POST', '/v1/warehouses', { name: 'Main', warehouseType: 'primary', contactName: 'Owner', phone: '9876543210', addressLine1: '5 Test Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' });
await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true)`, [sellerId, svc]);
const card = (await db.query(`INSERT INTO rate_cards (seller_id, name, state) VALUES ($1,'SR test','active') RETURNING id`, [sellerId])).rows[0].id;
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'national',0,500,5000,500,0)`, [card, svc]);
await db.query("INSERT INTO wallet_entries (seller_id,entry_type,amount_paise,reference_type,reference_id,idempotency_key,description) VALUES ($1,'credit',5000000,'wallet_recharge','seed',$2,'seed')", [sellerId, 'sr-seed-' + Date.now()]);
const START = 5000000;
const wallet = async () => Number((await db.query(`SELECT COALESCE(SUM(CASE WHEN entry_type IN ('credit','release') THEN amount_paise WHEN entry_type IN ('debit','hold') THEN -amount_paise ELSE amount_paise END),0)::bigint AS b FROM wallet_entries WHERE seller_id = $1`, [sellerId])).rows[0].b);

const stamp = Date.now().toString().slice(-6); let seq = 0;
const makeOrders = async (n, cod = false) => {
  const orders = Array.from({ length: n }, () => { const i = ++seq; return { warehouseId: wh.j.id, orderNumber: `SR${stamp}${i}`, paymentMode: cod ? 'cod' : 'prepaid', ...(cod ? { codAmountPaise: 89900 } : {}), customer: { fullName: 'Buyer Name' + i, phone: '9876543210', addressLine1: '12 Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, items: [{ sku: 'S', name: 'Item', quantity: 1, unitPricePaise: cod ? 89900 : 50000, weightG: 300 }], package: { weightG: 300, lengthMm: 100, widthMm: 100, heightMm: 100 } }; });
  const r = await call('POST', '/v1/orders/bulk', { orders }); return r.j.results.map((x) => x.id);
};
const queueBatch = async (ids) => (await call('POST', '/v1/shipments/assign-batch', { orderIds: ids })).j.id;
const batchOf = async (id) => (await call('GET', `/v1/shipments/assign-batch/${id}`)).j;
const until = async (id, pred, ms = 40000) => { const t0 = Date.now(); let b; while (Date.now() - t0 < ms) { b = await batchOf(id); if (pred(b)) return b; await sleep(250); } return b; };
const hook = (body, token = HOOK) => fetch(API + '/v1/webhooks/carrier-events', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-api-key': token } : {}) }, body: JSON.stringify(body) }).then((r) => r.status);
const shipRow = async (awb) => (await db.query('SELECT id, state::text AS state, provider_shipment_id, provider_id FROM shipments WHERE awb = $1', [awb])).rows[0];

// ---- 1. book 12 orders (prepaid) through the queue
let orders = await makeOrders(12);
let b = await until(await queueBatch(orders), (x) => !!x.finished_at);
T('12 orders booked through Shiprocket by the queue, none failed', b && b.assigned === 12 && b.failed === 0, JSON.stringify(b && { assigned: b.assigned, failed: b.failed, why: b.results?.find((x) => !x.ok)?.error }));
const ships = (await db.query(`SELECT awb, provider_shipment_id, shipping_charge_paise, provider_id FROM shipments WHERE seller_id = $1 AND state <> 'cancelled'`, [sellerId])).rows;
T('12 shipments with 12 different Shiprocket AWBs, on the Shiprocket courier', ships.length === 12 && new Set(ships.map((s) => s.awb)).size === 12 && ships.every((s) => /^SRF/.test(s.awb) && s.provider_id === provider));
T('Each shipment keeps the Shiprocket ORDER id (what cancel needs)', ships.every((s) => /^\d+$/.test(s.provider_shipment_id)) && new Set(ships.map((s) => s.provider_shipment_id)).size === 12);
const charged = ships.reduce((s, x) => s + gross(Number(x.shipping_charge_paise)), 0);
T('Wallet = start minus the 12 charges, once each', (await wallet()) === START - charged && charged > 0, JSON.stringify([await wallet(), START - charged]));
for (let i = 0; i < 40 && (fake.stats.calls['POST /courier/generate/pickup'] || 0) < 12; i++) await sleep(250); // pickup requests follow the booking in the background lane
T('One login, one pickup location, and per parcel one order / serviceability check / AWB / pickup request', fake.stats.calls['POST /auth/login'] === 1 && fake.stats.calls['POST /settings/company/addpickup'] === 1 && fake.stats.calls['POST /orders/create/adhoc'] === 12 && fake.stats.calls['GET /courier/serviceability/'] === 12 && fake.stats.calls['POST /courier/assign/awb'] === 12 && fake.stats.calls['POST /courier/generate/pickup'] === 12, JSON.stringify(fake.stats.calls));
const ob = fake.stats.lastOrderBody;
T('The order sent to Shiprocket has the right fields (Prepaid, kg, cm, pincodes, items, pickup name)', ob && ob.payment_method === 'Prepaid' && ob.weight === 0.3 && ob.length === 10 && ob.billing_pincode === '400002' && ob.billing_country === 'India' && ob.order_items[0].units === 1 && ob.order_items[0].selling_price === 500 && /^NX-/.test(ob.pickup_location) && ob.sub_total === 500, JSON.stringify({ pm: ob?.payment_method, w: ob?.weight, sub: ob?.sub_total }));
T('The courier id chosen by the seller (10) is what was assigned', fake.stats.assignBodies.every((x) => x.courier_id === '10'));

// ---- 2. COD order carries the amount to collect
const cod = await makeOrders(1, true);
await until(await queueBatch(cod), (x) => !!x.finished_at);
T('A COD order is sent as COD with the amount to collect (899)', fake.stats.lastOrderBody.payment_method === 'COD' && fake.stats.lastOrderBody.sub_total === 899, JSON.stringify({ pm: fake.stats.lastOrderBody.payment_method, sub: fake.stats.lastOrderBody.sub_total }));

// ---- 3. webhooks
const a1 = ships[0].awb; const a2 = ships[1].awb; const a3 = ships[2].awb;
const scans = (...rows) => rows.map(([date, id, label, activity]) => ({ date, 'sr-status': String(id), 'sr-status-label': label, activity, location: 'Hub' }));
T('A webhook with no token is refused (401)', (await hook({ awb: a1, current_status: 'IN TRANSIT' }, null)) === 401);
T('A webhook with a wrong token is refused (401)', (await hook({ awb: a1, current_status: 'IN TRANSIT' }, 'wrong-token-wrong-token-1234')) === 401);
T('A webhook with the right token is accepted', (await hook({ awb: a1, current_status: 'IN TRANSIT', current_status_id: 18, scans: scans(['2026-11-20 10:00:00', 6, 'SHIPPED', 'Picked up'], ['2026-11-20 20:00:00', 18, 'IN TRANSIT', 'Reached hub']) })) === 200);
T('...and the parcel is in transit', (await shipRow(a1)).state === 'in_transit');
await hook({ awb: a2, current_status: 'UNDELIVERED', current_status_id: 21, scans: scans(['2026-11-20 10:00:00', 6, 'SHIPPED', 'Picked up'], ['2026-11-21 16:30:00', 21, 'UNDELIVERED', 'Customer not available']) });
const ndr = (await db.query('SELECT reason_detail, attempt_number, state::text AS state FROM ndr_cases WHERE shipment_id = $1', [(await shipRow(a2)).id])).rows[0];
T('An UNDELIVERED scan opens an NDR case with the courier\'s real reason, attempt 1', (await shipRow(a2)).state === 'ndr' && ndr && /not available/i.test(ndr.reason_detail) && ndr.attempt_number === 1 && ndr.state === 'open', JSON.stringify(ndr));
await hook({ awb: a2, current_status: 'UNDELIVERED', current_status_id: 21, scans: scans(['2026-11-20 10:00:00', 6, 'SHIPPED', 'Picked up'], ['2026-11-21 16:30:00', 21, 'UNDELIVERED', 'Customer not available'], ['2026-11-21 20:00:00', 18, 'IN TRANSIT', 'Hub scan']) });
T('A hub scan after the NDR does not leave the parcel "in transit" while Shiprocket still says UNDELIVERED', (await shipRow(a2)).state === 'ndr', (await shipRow(a2)).state);
await hook({ awb: a3, current_status: 'DELIVERED', current_status_id: 7, scans: scans(['2026-11-20 10:00:00', 6, 'SHIPPED', 'Picked up'], ['2026-11-22 12:00:00', 7, 'DELIVERED', 'Delivered']) });
T('A DELIVERED webhook delivers the parcel', (await shipRow(a3)).state === 'delivered');
const a4 = ships[3].awb;
await hook({ awb: a4, current_status: 'RTO INITIATED', current_status_id: 9, scans: scans(['2026-11-20 10:00:00', 6, 'SHIPPED', 'Picked up'], ['2026-11-22 12:00:00', 9, 'RTO INITIATED', 'Return started']) });
T('An RTO INITIATED webhook starts the return', (await shipRow(a4)).state === 'rto');
const before = await wallet();
await hook({ awb: a1, current_status: 'IN TRANSIT', current_status_id: 18, scans: scans(['2026-11-20 10:00:00', 6, 'SHIPPED', 'Picked up'], ['2026-11-20 20:00:00', 18, 'IN TRANSIT', 'Reached hub']) });
T('The same webhook again changes nothing (idempotent)', (await shipRow(a1)).state === 'in_transit' && (await wallet()) === before);

// ---- 4. cancel uses the Shiprocket ORDER id and refunds once
const s5 = ships[4]; const shipId5 = (await shipRow(s5.awb)).id; const w0 = await wallet();
const c1 = await call('POST', `/v1/shipments/${shipId5}/cancel`, {});
T('Cancelling a booked parcel works', c1.s === 200 || c1.s === 202, JSON.stringify(c1.j).slice(0, 160));
T('...it asked Shiprocket to cancel that parcel\'s ORDER id', fake.stats.cancels.includes(Number(s5.provider_shipment_id)), JSON.stringify(fake.stats.cancels));
T('...and refunded the exact charge once', (await wallet()) === w0 + gross(Number(s5.shipping_charge_paise)), JSON.stringify([w0, await wallet(), s5.shipping_charge_paise]));
const gstRows = (await db.query(`SELECT entry_type, amount_paise::int a, gst_paise::int g FROM wallet_entries WHERE reference_id = $1 ORDER BY created_at`, [shipId5])).rows;
T('The booking debit stores its 18% GST, and the refund returns the same GST', gstRows.length === 2 && gstRows[0].g === Math.round(Number(s5.shipping_charge_paise) * 0.18) && gstRows[0].a === gross(Number(s5.shipping_charge_paise)) && gstRows[1].entry_type === 'credit' && gstRows[1].g === gstRows[0].g && gstRows[1].a === gstRows[0].a, JSON.stringify(gstRows));
await call('POST', `/v1/shipments/${shipId5}/cancel`, {});
T('Cancelling again refunds nothing more', (await wallet()) === w0 + gross(Number(s5.shipping_charge_paise)));

// ---- 5. the tracking poll (safety net) updates a parcel without any webhook
const a6 = ships[5].awb;
fake.mode.tracking = { track_status: 1, shipment_status: 7, shipment_track: [{ current_status: 'Delivered' }], shipment_track_activities: scans(['2026-11-20 10:00:00', 6, 'SHIPPED', 'Picked up'], ['2026-11-23 12:00:00', 7, 'DELIVERED', 'Delivered to customer']) };
const env = { ...process.env, DATABASE_URL: (process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd'), SHIPROCKET_EMAIL: 'api@test.example', SHIPROCKET_PASSWORD: 'pw', SHIPROCKET_BASE_URL: 'http://127.0.0.1:4666', SHIPROCKET_WEBHOOK_TOKEN: HOOK, NODE_ENV: 'development' };
const polled = (await run(`npx tsx -e "import('./src/lib/trackingPoll.ts').then((m) => m.pollOnce({ error: console.error, warn: () => {}, info: () => {} })).then((n) => { console.log('POLLED ' + n); process.exit(0); })"`, { cwd: new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), encoding: 'utf8', env })).stdout;
T('The tracking poll asked Shiprocket per AWB and delivered the parcel', /POLLED \d+/.test(polled) && (await shipRow(a6)).state === 'delivered' && (fake.stats.calls['GET /courier/track/awb'] || 0) >= 1, (polled.match(/POLLED \d+/) || [''])[0]);
fake.mode.tracking = null;

// ---- 6. Shiprocket's own wallet is empty: orders are kept (paused), a top-up books them by themselves
fake.mode.nobalance = true; fake.mode.balance = -250;
orders = await makeOrders(8);
const pausedBatch = await queueBatch(orders);
let pb = await until(pausedBatch, (x) => x.paused === 8, 20000);
T('Empty Shiprocket wallet: all 8 orders are PAUSED, none failed, nothing charged for them', pb && pb.paused === 8 && pb.failed === 0 && pb.assigned === 0 && !pb.finished_at, JSON.stringify(pb && { paused: pb.paused, failed: pb.failed, assigned: pb.assigned }));
const sum = (await call('GET', '/v1/shipments/summary')).j;
T('Track is told booking is paused (the balance is never sent)', sum.bookingPaused === true && !JSON.stringify(sum).includes('250'), JSON.stringify({ bookingPaused: sum.bookingPaused }));
const wPaused = await wallet(); fake.mode.nobalance = false; fake.mode.balance = 9000;
pb = await until(pausedBatch, (x) => !!x.finished_at, 60000);
T('After the top-up all 8 are booked automatically', pb && pb.assigned === 8 && pb.failed === 0, JSON.stringify(pb && { assigned: pb.assigned, failed: pb.failed, paused: pb.paused }));
T('Each of the 8 was ordered once at Shiprocket (a retry reuses the order, no duplicates) and charged once', (await db.query(`SELECT count(*)::int AS n FROM (SELECT order_id FROM shipments WHERE seller_id = $1 GROUP BY order_id HAVING count(*) > 1) x`, [sellerId])).rows[0].n === 0 && (await wallet()) < wPaused);

// ---- Admin > Integrations > Import couriers: the aggregator's courier list becomes courier + service rows (safe to repeat)
const adminClient = (() => {
const client = () => {
  let jar = ''; let csrf = '';
  return async (m, p, b) => {
    const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}) }, body: b ? JSON.stringify(b) : undefined });
    const sc = r.headers.getSetCookie?.() ?? [];
    if (sc.length) {
      const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2)));
      for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; }
      jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || '');
    }
    let j = null; try { j = await r.json(); } catch { /* empty body */ }
    return { s: r.status, j };
  };
};
async function adminLogin(email, password) {
  await db.query('DELETE FROM admin_email_otps'); // a still-valid code from an earlier run would be reused and not returned to this test (local database only)
  const c = client();
  const a = await c('POST', '/v1/admin/auth/login', { email, password });
  if (a.s === 202 && a.j?.otpToken) {
    const code = a.j.devCode;
    const b = await c('POST', '/v1/admin/auth/verify-otp', { otpToken: a.j.otpToken, code });
    return { c, step: b.s };
  }
  return { c, step: a.s, body: a.j };
}

return { adminLogin };
})();
const adm = await adminClient.adminLogin('admin@nexgo.in', 'Admin@456');
const imp1 = await adm.c('POST', '/v1/admin/aggregators/shiprocket/import-couriers', {});
const rows = (await db.query("SELECT s.external_service_id, s.service_provider FROM courier_services s JOIN courier_providers p ON p.id = s.provider_id WHERE p.aggregator = 'shiprocket' AND s.external_service_id = '900'")).rows;
T('Import couriers creates the Shiprocket courier services (labelled Shiprocket, id = courier_company_id)', imp1.s === 200 && imp1.j.offered >= 1 && rows.length >= 1 && rows.every((r) => r.service_provider === 'Shiprocket'), JSON.stringify([imp1.s, imp1.j, rows.length]));
const imp2 = await adm.c('POST', '/v1/admin/aggregators/shiprocket/import-couriers', {});
T('Importing again adds nothing new', imp2.s === 200 && imp2.j.newServices === 0 && imp2.j.newProviders === 0, JSON.stringify(imp2.j));
const listed = (await db.query("SELECT s.display_name AS name, s.code FROM courier_services s JOIN courier_providers p ON p.id = s.provider_id WHERE p.aggregator = 'shiprocket' AND s.code IN ('blue-dart-air-900', 'aramex-worldwide-901', 'delhivery-back-surface-902')")).rows;
T("Fetch couriers adds every active domestic courier on Shiprocket's courier list (Blue Dart Air)", listed.some((r) => r.name === 'Blue Dart Air'), JSON.stringify(listed));
T('International and reverse services on the list are not added', !listed.some((r) => r.name !== 'Blue Dart Air'), JSON.stringify(listed));
const seeded = (await db.query("SELECT count(*)::int AS n FROM courier_services s JOIN courier_providers p ON p.id = s.provider_id WHERE p.aggregator = 'shiprocket' AND s.code IN ('amazon-shipping-surface-2kg-32', 'delhivery-surface-43', 'xpressbees-surface-5kg-25')")).rows[0].n;
T('The bookable Shiprocket couriers are there after migrating (migration 0080)', seeded === 3, String(seeded));

// ---- A Shiprocket service with no courier id (like "Xpressbees 250gm Surface", 2026-12-07) is never offered or used, even with access + a cheaper rate.
const unmapped = (await db.query("INSERT INTO courier_services (provider_id, code, display_name, service_type, typical_delivery_days, max_delivery_days) VALUES ($1,$2,'Delhivery 250gm','surface',3,6) RETURNING id", [provider, code + '-250'])).rows[0].id;
await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true)`, [sellerId, unmapped]);
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'national',0,500,100,500,0)`, [card, unmapped]);
const opts = (await call('GET', '/v1/shipping/courier-options')).j.items.map((x) => x.service_code);
T('A service with no courier id is not offered to the seller', !opts.includes(code + '-250') && opts.includes(code + '-surface'), JSON.stringify(opts));
const [unOrder] = await makeOrders(1); await call('PATCH', `/v1/orders/${unOrder}/state`, { state: 'ready_to_ship' });
const direct = await call('POST', '/v1/shipments/book', { orderId: unOrder, providerCode: code, serviceCode: code + '-250' }, { 'idempotency-key': 'unmapped-' + Date.now() });
T('Booking it directly is refused with a plain reason, nothing sent to Shiprocket', direct.s >= 400 && direct.s < 500 && /not set up for booking/i.test(JSON.stringify(direct.j)), JSON.stringify([direct.s, direct.j]));
const ub = await until(await queueBatch([unOrder]), (x) => !!x.finished_at);
const unShip = (await db.query('SELECT cs.code FROM shipments sh JOIN courier_services cs ON cs.id = sh.service_id WHERE sh.order_id = $1', [unOrder])).rows[0];
T('Auto-assign skips it and books the mapped courier', unShip?.code === code + '-surface', JSON.stringify([ub?.done, ub?.failed, unShip]));

// ---- Once the aggregator gives the id, an admin sets it on Couriers and the service is bookable at once (no deploy).
const clash = await adm.c('PATCH', `/v1/admin/courier-services/${unmapped}`, { externalServiceId: '10' });
T('Setting an id another active service already uses is refused', clash.s === 409, JSON.stringify([clash.s, clash.j]));
const setId = await adm.c('PATCH', `/v1/admin/courier-services/${unmapped}`, { externalServiceId: '6080' });
const opts2 = (await call('GET', '/v1/shipping/courier-options')).j.items.map((x) => x.service_code);
T('After the admin sets the courier id the service is offered to the seller', setId.s === 200 && opts2.includes(code + '-250'), JSON.stringify([setId.s, opts2]));
T('Setting the id is audited', (await db.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'courier.service_id_set' AND target_id = $1", [unmapped])).rows[0].n === 1);
const sellerTry = await call('PATCH', `/v1/admin/courier-services/${unmapped}`, { externalServiceId: '1' });
T('A seller cannot set courier ids', sellerTry.s === 401 || sellerTry.s === 403, String(sellerTry.s));

// ---- The rate card of a courier says what happens to a parcel heavier than its base weight: 'split' = parts of the base weight, each booked and charged on its own.
await db.query("UPDATE rate_card_rates SET base_weight_g = 250, overweight_mode = 'split' WHERE rate_card_id = $1 AND service_id = $2", [card, svc]);
const walletBefore = await wallet();
const [bigOrder] = await makeOrders(1); // 300 g
const sb = await until(await queueBatch([bigOrder]), (x) => !!x.finished_at);
const kids = (await db.query("SELECT o.order_number, o.state::text st, o.total_weight_g w, sh.awb, sh.shipping_charge_paise::int ch FROM orders o LEFT JOIN shipments sh ON sh.order_id = o.id WHERE o.seller_id = $1 AND o.order_number LIKE $2 ORDER BY o.order_number", [sellerId, `SR${stamp}%-S%`])).rows;
const parentRow = (await db.query("SELECT state::text st, notes FROM orders WHERE id = $1", [bigOrder])).rows[0];
T('Rate card says split: a 300 g order on a 250 g base becomes a 250 g and a 50 g parcel, both booked through the queue', sb && sb.assigned === 1 && kids.length === 2 && kids.every((k) => k.awb && k.st === 'booked') && kids[0].w === 250 && kids[1].w === 50, JSON.stringify([sb && { a: sb.assigned, f: sb.failed, why: sb.results?.find((x) => !x.ok)?.error }, kids]));
T('Each part is charged its own base price (two charges), and the wallet shows exactly that', kids.length === 2 && kids.every((k) => k.ch === 5000) && (await wallet()) === walletBefore - 2 * gross(5000), JSON.stringify([kids.map((k) => k.ch), walletBefore - (await wallet())]));
T('The original order is cancelled with a note saying where it went', parentRow.st === 'cancelled' && /Split into/.test(parentRow.notes || ''), JSON.stringify(parentRow));
const [bigOrder2] = await makeOrders(1); await call('PATCH', `/v1/orders/${bigOrder2}/state`, { state: 'ready_to_ship' });
const svcCode = (await db.query('SELECT code FROM courier_services WHERE id = $1', [svc])).rows[0].code;
const q = await call('POST', '/v1/shipping/quotes', { destinationPincode: '400002', pickupPincode: '400001', weightG: 300, paymentMode: 'prepaid', orderValue: 500 }); const qt = JSON.stringify(q.j || {});
T('The quote says it ships as 2 parcels', /"parts":2/.test(qt), qt.slice(0, 300));
const direct2 = await call('POST', '/v1/shipments/book', { orderId: bigOrder2, providerCode: code, serviceCode: svcCode }, { 'idempotency-key': 'split-direct-' + Date.now() });
const kids2 = (await db.query("SELECT o.order_number, sh.awb FROM orders o JOIN shipments sh ON sh.order_id = o.id WHERE o.seller_id = $1 AND o.notes LIKE $2", [sellerId, `%of order SR${stamp}%`])).rows;
T('Book now on the same courier splits and books both parts (one response, two AWBs)', direct2.s === 201 && /,/.test(direct2.j?.shipment?.awb || '') && kids2.length >= 4, JSON.stringify([direct2.s, direct2.j, kids2.length]));
await db.query("UPDATE rate_card_rates SET overweight_mode = 'step' WHERE rate_card_id = $1 AND service_id = $2", [card, svc]);

// ---- Shiprocket's price check is asked about THE chosen courier (its unfiltered list is a short, price-ranked selection)
fake.mode.shortlist = 0; // the unfiltered list does not mention our courier at all (as when it is not among the cheapest)
const [offList] = await makeOrders(1); // 300 g
const offB = await until(await queueBatch([offList]), (x) => !!x.finished_at);
T('A courier missing from Shiprocket\'s short price list is still booked (we ask about that courier)', offB && offB.assigned === 1 && offB.failed === 0, JSON.stringify(offB && { a: offB.assigned, f: offB.failed, why: offB.results?.find((x) => !x.ok)?.error }));
fake.mode.maxWeight = { 10: 0.2 }; // takes not even the rate card's first weight (0.25 kg): parts would not help, so this one really is refused
const [heavy] = await makeOrders(1); await call('PATCH', `/v1/orders/${heavy}/state`, { state: 'ready_to_ship' });
const createdBefore = fake.stats.ordersCreated;
const hb = await call('POST', '/v1/shipments/book', { orderId: heavy, providerCode: code, serviceCode: svcCode }, { 'idempotency-key': 'heavy-' + Date.now() });
T('A 0.3 kg parcel on a product that stops below the rate card first weight is refused with the weight in the reason', hb.s === 422 && /0\.3 kg/.test(hb.j?.error || hb.j?.message || ''), JSON.stringify([hb.s, hb.j]));
T('...and no stray order is left at Shiprocket (checked before the order is created)', fake.stats.ordersCreated === createdBefore, `${createdBefore} -> ${fake.stats.ordersCreated}`);
const hasSvc = (list) => (list || []).some((x) => JSON.stringify(x).includes(svcCode));
const q200 = await call('POST', '/v1/shipping/quotes', { destinationPincode: '400002', pickupPincode: '400001', weightG: 200, paymentMode: 'prepaid', orderValue: 500 });
const q300 = await call('POST', '/v1/shipping/quotes', { destinationPincode: '400002', pickupPincode: '400001', weightG: 300, paymentMode: 'prepaid', orderValue: 500 });
T('The refusal of a 0.3 kg parcel does not hide the courier for a 0.2 kg parcel on the same lane', hasSvc(q200.j?.quotes) && !hasSvc(q200.j?.unavailable), JSON.stringify(q200.j?.unavailable));
T('...but a 0.3 kg parcel now shows it as not available, with the reason', !hasSvc(q300.j?.quotes) && hasSvc(q300.j?.unavailable), JSON.stringify(q300.j?.unavailable));
const boxed = { destinationPincode: '400003', pickupPincode: '400001', weightG: 150, paymentMode: 'prepaid', orderValue: 500 };
await db.query(`INSERT INTO courier_lane_refusals (service_id, pickup_pincode, destination_pincode, reason, refused_weight_g) VALUES ($1, '400001', '400003', 'box', 750)`, [svc]);
const qBig = await call('POST', '/v1/shipping/quotes', { ...boxed, lengthMm: 300, widthMm: 250, heightMm: 50 });
const qSmall = await call('POST', '/v1/shipping/quotes', { ...boxed, lengthMm: 180, widthMm: 100, heightMm: 30 });
T('A refusal for a 0.75 kg box hides the courier for that box only, not for a small box of the same weight', !hasSvc(qBig.j?.quotes) && hasSvc(qSmall.j?.quotes), JSON.stringify([qBig.j?.unavailable, qSmall.j?.unavailable]));
// "Do not refuse the order, charge more": the card says 'step', the courier stops at 0.25 kg, so the order goes in parts instead of failing.
fake.mode.maxWeight = { 10: 0.25 };
{ const tooHeavy = await makeOrders(2); await call('PATCH', `/v1/orders/${tooHeavy[0]}/state`, { state: 'ready_to_ship' });
const w0 = await wallet(); const created0 = fake.stats.ordersCreated;
const now1 = await call('POST', '/v1/shipments/book', { orderId: tooHeavy[0], providerCode: code, serviceCode: svcCode }, { 'idempotency-key': 'too-heavy-' + Date.now() });
T('Book now: a parcel too heavy for the courier is booked in two parts, not refused', now1.s === 201 && (now1.j?.shipment?.awb || '').split(',').length === 2, JSON.stringify([now1.s, now1.j]));
const q1 = await until(await queueBatch([tooHeavy[1]]), (x) => !!x.finished_at);
T('...the same through the assign queue', q1?.assigned === 1 && q1.failed === 0, JSON.stringify(q1?.results));
T('...charged once per part, and no stray order at Shiprocket', w0 - (await wallet()) === 4 * gross(5000) && fake.stats.ordersCreated === created0 + 4, JSON.stringify([w0 - (await wallet()), fake.stats.ordersCreated - created0])); }
// The real case of 2026-12-18: 150 g COD in a 30x25x5 cm box bills 750 g on a courier that stops at 250 g.
await db.query("UPDATE rate_card_rates SET overweight_mode = 'split' WHERE rate_card_id = $1 AND service_id = $2", [card, svc]);
const boxNo = `BOX${stamp}`; const boxWallet = await wallet();
const boxOrder = (await call('POST', '/v1/orders/bulk', { orders: [{ warehouseId: wh.j.id, orderNumber: boxNo, paymentMode: 'cod', codAmountPaise: 35000, customer: { fullName: 'Box Buyer', phone: '9876543210', addressLine1: '12 Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, items: [{ sku: 'S', name: 'Item', quantity: 1, unitPricePaise: 35000, weightG: 150 }], package: { weightG: 150, lengthMm: 300, widthMm: 250, heightMm: 50 } }] })).j.results[0].id;
const boxB = await until(await queueBatch([boxOrder]), (x) => !!x.finished_at);
const boxKids = (await db.query("SELECT o.total_weight_g::int w, o.volumetric_weight_g::int v, o.cod_amount_paise::int cod, sh.awb, sh.shipping_charge_paise::int ch FROM orders o LEFT JOIN shipments sh ON sh.order_id = o.id WHERE o.seller_id = $1 AND o.order_number LIKE $2 ORDER BY o.order_number", [sellerId, `${boxNo}-S%`])).rows;
T('A light parcel in a big box (bills 750 g) is booked as three 250 g parcels', boxB?.assigned === 1 && boxKids.length === 3 && boxKids.every((k) => k.awb && k.w === 50 && k.v === 250), JSON.stringify([boxB?.results, boxKids]));
T('...the COD adds up to the order, and the wallet pays exactly the three charges', boxKids.reduce((s, k) => s + k.cod, 0) === 35000 && boxWallet - (await wallet()) === boxKids.reduce((s, k) => s + gross(k.ch), 0), JSON.stringify(boxKids));
await db.query("UPDATE rate_card_rates SET overweight_mode = 'step' WHERE rate_card_id = $1 AND service_id = $2", [card, svc]);
fake.mode.shortlist = Infinity; fake.mode.maxWeight = {};

// ---- monthly invoices: last month's used packets (cancelled ones left out), one invoice per seller, a second run creates nothing
const lastMonth = `(date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - interval '10 days') AT TIME ZONE 'Asia/Kolkata'`;
const billable = (await db.query(`UPDATE shipments SET booked_at = ${lastMonth} WHERE id IN (SELECT id FROM shipments WHERE seller_id = $1 AND state <> 'cancelled' ORDER BY created_at LIMIT 3) RETURNING shipping_charge_paise::int c`, [sellerId])).rows;
await db.query(`UPDATE shipments SET booked_at = ${lastMonth} WHERE seller_id = $1 AND state = 'cancelled'`, [sellerId]);
const run1 = await adm.c('POST', '/v1/admin/invoices/generate-month', {});
const inv = (await db.query('SELECT shipment_count::int n, subtotal_paise::int sub, gst_paise::int gst, period_start::text ps, period_end::text pe FROM invoices WHERE seller_id = $1', [sellerId])).rows;
const sub = billable.reduce((x, r) => x + r.c, 0);
T('Monthly invoice: last month, only the used (not cancelled) packets, GST 18% on top', run1.s === 200 && inv.length === 1 && inv[0].n === billable.length && inv[0].sub === sub && inv[0].gst === Math.floor(sub * 0.18) && inv[0].ps.endsWith('-01'), JSON.stringify({ s: run1.s, j: run1.j, inv, sub }));
const run2 = await adm.c('POST', '/v1/admin/invoices/generate-month', {});
T('Running the month again creates no second invoice', run2.s === 200 && (await db.query('SELECT count(*)::int n FROM invoices WHERE seller_id = $1', [sellerId])).rows[0].n === 1, JSON.stringify(run2.j));

// ---- The pages show what the wallet really paid: a parcel booked before wallet debits carried GST (gst_paise NULL) shows no GST.
const old = (await db.query(`SELECT s.id, s.awb, s.shipping_charge_paise::int c FROM shipments s WHERE s.seller_id = $1 AND s.state <> 'cancelled' ORDER BY s.created_at LIMIT 1`, [sellerId])).rows[0];
await db.query('ALTER TABLE wallet_entries DISABLE TRIGGER USER'); // the ledger is append-only: only this test rewrites one row into its pre-GST form
await db.query(`UPDATE wallet_entries SET amount_paise = amount_paise - gst_paise, gst_paise = NULL WHERE reference_type = 'shipment' AND reference_id = $1`, [old.id]);
await db.query('ALTER TABLE wallet_entries ENABLE TRIGGER USER');
const charges = (await call('GET', '/v1/billing/shipping-charges?pageSize=1000')).j;
const paid = Number((await db.query(`SELECT COALESCE(SUM(CASE WHEN entry_type = 'debit' THEN amount_paise ELSE -amount_paise END),0)::bigint v FROM wallet_entries WHERE seller_id = $1 AND reference_type IN ('shipment','shipment_cancel','weight_dispute')`, [sellerId])).rows[0].v);
const oldRow = charges.items.find((r) => r.awb === old.awb);
T('Shipping charges: a pre-GST parcel shows no GST, the others do', oldRow.gst_paise === null && charges.items.some((r) => Number(r.gst_paise) > 0), JSON.stringify(oldRow));
T('Shipping charges total = exactly what the wallet paid', charges.totalChargesPaise === paid && charges.items.reduce((n, r) => n + Number(r.total_paise) + Number(r.gst_paise || 0), 0) === paid, JSON.stringify([charges.totalChargesPaise, paid]));
const dash = (await call('GET', '/v1/analytics/dashboard?days=29')).j;
T('Dashboard shipping spend = exactly what the wallet paid', dash.metrics.shippingSpendPaise === paid, JSON.stringify([dash.metrics.shippingSpendPaise, paid]));

// ---- GST on old parcels: checking charges nothing; a decision is recorded once, debits exactly its amount, and can never be edited
const day = (offset) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);
const gstUrl = `/v1/admin/sellers/${sellerId}/gst-arrears`; const w1 = await wallet(); const due = Math.round(old.c * 0.18);
const seen = (await adm.c('GET', `${gstUrl}?from=${day(-60)}&to=${day(0)}`)).j;
T('GST check finds only the pre-GST parcel and debits nothing', seen.parcels === 1 && seen.duePaise === due && (await wallet()) === w1, JSON.stringify(seen));
const decision = { from: day(-60), to: day(0), expectedDuePaise: due, alreadyCollectedPaise: 200, chargePaise: due - 300, reason: 'Test: part collected by hand, 1 rupee waived', approvedBy: 'Test Owner' };
const over = await adm.c('POST', gstUrl, { ...decision, chargePaise: due }); const stale = await adm.c('POST', gstUrl, { ...decision, expectedDuePaise: due + 1 }); const noReason = await adm.c('POST', gstUrl, { ...decision, reason: '' });
T('Refused: more than the GST due, a stale figure, no reason', over.s === 422 && stale.s === 409 && noReason.s === 400 && (await wallet()) === w1, JSON.stringify([over.s, stale.s, noReason.s]));
const both = await Promise.all([adm.c('POST', gstUrl, decision), adm.c('POST', gstUrl, decision)]);
T('Two clicks at once record one decision and debit once', both.map((r) => r.s).sort().join() === '201,409' && (await wallet()) === w1 - (due - 300), JSON.stringify(both));
const rec = (await adm.c('GET', `${gstUrl}?from=${day(-60)}&to=${day(0)}`)).j.decisions;
T('The record keeps amounts, reason, approver and admin', rec.length === 1 && Number(rec[0].waived_paise) === 100 && rec[0].approved_by === 'Test Owner' && rec[0].decided_by === 'admin@nexgo.in' && rec[0].reason === decision.reason, JSON.stringify(rec));
const locked = await Promise.all(['UPDATE gst_arrears_decisions SET charged_paise = 0', 'DELETE FROM gst_arrears_decisions'].map((sql) => db.query(sql).then(() => false, (e) => /append-only/.test(e.message))));
T('A recorded decision cannot be changed or deleted', locked.every(Boolean));
const line = (await call('GET', '/v1/billing/wallet?pageSize=5')).j.items.find((r) => r.txn_type === 'GST on earlier parcels');
T('The seller sees the debit as GST in Wallet Transactions', Number(line?.debit_paise) === due - 300 && Number(line?.gst_paise) === due - 300, JSON.stringify(line));
T('A seller cannot open or record GST decisions', [401, 403].includes((await call('GET', `${gstUrl}?from=${day(-60)}&to=${day(0)}`)).s) && [401, 403].includes((await call('POST', gstUrl, decision)).s));

console.log(out.join('\n'));
console.log(`\n${out.filter((x) => x.startsWith('PASS')).length}/${out.length} passed`);
await db.end(); fake.close(); process.exit(0);
