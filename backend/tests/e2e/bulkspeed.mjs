// Throughput of a big "assign a courier to all" batch (the client's case: 1,000 orders, one courier for all) against a FAKE aggregator that answers every
// call in BULK_LATENCY_MS (default 700). Prints orders per second, courier calls per booking and the peak number of calls in flight, and checks that every
// order is booked exactly once and charged exactly once. Run through the harness: cd backend && npm run test:e2e bulkspeed
import { createRequire } from 'node:module';
import { startFakeAggregator } from '../support/fakeAggregator.mjs';
import { startFakeShiprocket } from '../support/fakeShiprocket.mjs';
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
// BULK_AGGREGATOR=shiprocket: the same batch through a fake Shiprocket that refuses (HTTP 429) more than BULK_SR_PER_SECOND calls a second, like production.
const SR = process.env.BULK_AGGREGATOR === 'shiprocket'; const PER_SECOND = Number(process.env.BULK_SR_PER_SECOND || 10);
const N = Number(process.env.BULK_ORDERS || (SR ? 200 : 1000)); const LATENCY = Number(process.env.BULK_LATENCY_MS || (SR ? 300 : 700));
const db = new pg.Client({ connectionString: (process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd') }); await db.connect();
const out = []; const T = (n, ok, d = '') => out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : ''));

let svc; let fake; let serviceCode = 'delhivery-250-gms';
if (SR) {
  const code = 'srbulk-' + Date.now().toString(36); serviceCode = code + '-surface';
  const pid = (await db.query("INSERT INTO courier_providers (code, name, integration_state, supports_cod, aggregator) VALUES ($1,'Delhivery SR','live',true,'shiprocket') RETURNING id", [code])).rows[0].id;
  svc = { pid, id: (await db.query("INSERT INTO courier_services (provider_id, code, display_name, service_type, typical_delivery_days, max_delivery_days, external_service_id) VALUES ($1,$2,'Delhivery Surface','surface',3,6,'10') RETURNING id", [pid, serviceCode])).rows[0].id };
  fake = startFakeShiprocket({ port: 4666, latencyMs: LATENCY, courierIds: [10] }); fake.mode.perSecond = PER_SECOND; fake.stats.peak = 0; fake.stats.repeatShips = 0;
} else {
  svc = (await db.query("SELECT cs.id, cs.external_service_id AS ext, cp.id AS pid FROM courier_services cs JOIN courier_providers cp ON cp.id = cs.provider_id WHERE cs.code = 'delhivery-250-gms'")).rows[0];
  await db.query("UPDATE courier_providers SET aggregator = 'lorrigo' WHERE id = $1", [svc.pid]);
  fake = startFakeAggregator({ port: 4555, latencyMs: LATENCY, courierIds: [svc.ext] });
  // BULK_LORRIGO_PER_SECOND: the fake Lorrigo refuses (HTTP 429, no Retry-After) more than this many calls a second. Lorrigo's real limit is unknown.
  fake.mode.perSecond = Number(process.env.BULK_LORRIGO_PER_SECOND || 0);
}

let jar = ''; let csrf = '';
const call = async (m, p, b) => {
  const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}) }, body: b ? JSON.stringify(b) : undefined });
  const sc = r.headers.getSetCookie?.() ?? [];
  if (sc.length) {
    const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2)));
    for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; }
    jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || '');
  }
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { s: r.status, j };
};
const email = `bulk${Date.now()}@example.com`;
await call('POST', '/v1/auth/signup', { fullName: 'Bulk Tester', email, password: 'Str0ng-Passw0rd!x', businessName: 'Bulk Co', legalName: 'Bulk Co', phone: '9876543210' });
await call('POST', '/v1/seller/agreement', {});
const sellerId = (await db.query('SELECT s.id FROM sellers s JOIN seller_memberships m ON m.seller_id = s.id JOIN users u ON u.id = m.user_id WHERE u.email = $1', [email])).rows[0].id;
const wh = await call('POST', '/v1/warehouses', { name: 'Main', warehouseType: 'primary', contactName: 'Owner', phone: '9876543210', addressLine1: '5 Test Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' });
await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true)`, [sellerId, svc.id]);
const card = (await db.query(`INSERT INTO rate_cards (seller_id, name, state) VALUES ($1,'Bulk test','active') RETURNING id`, [sellerId])).rows[0].id;
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'national',0,500,5000,500,0)`, [card, svc.id]);
const START = 100_000_000;
await db.query("INSERT INTO wallet_entries (seller_id,entry_type,amount_paise,reference_type,reference_id,idempotency_key,description) VALUES ($1,'credit',$2,'wallet_recharge','seed',$3,'seed')", [sellerId, START, 'bulk-seed-' + Date.now()]);
// A seller with history: thousands of earlier wallet entries (every booking reads the balance).
await db.query(`INSERT INTO wallet_entries (seller_id,entry_type,amount_paise,reference_type,reference_id,idempotency_key,description) SELECT $1,'credit',1,'wallet_recharge','hist','bulk-hist-'||g,'history' FROM generate_series(1,20000) g`, [sellerId]);
const startBalance = START + 20000;

const stamp = Date.now().toString().slice(-6);
const orders = Array.from({ length: N }, (_, k) => ({ warehouseId: wh.j.id, orderNumber: `BK${stamp}${k + 1}`, paymentMode: 'prepaid', customer: { fullName: 'Buyer ' + k, phone: '9876543210', addressLine1: '12 Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, items: [{ sku: 'S', name: 'Item', quantity: 1, unitPricePaise: 50000, weightG: 300 }], package: { weightG: 300, lengthMm: 100, widthMm: 100, heightMm: 100 } }));
const ids = [];
for (let i = 0; i < orders.length; i += 50) { const r = await call('POST', '/v1/orders/bulk', { orders: orders.slice(i, i + 50) }); ids.push(...r.j.results.map((x) => x.id)); }

const before = JSON.parse(JSON.stringify(fake.stats.calls)); fake.stats.peak = 0;
const t0 = Date.now();
const q = await call('POST', '/v1/shipments/assign-batch', { orderIds: ids, providerCode: (await db.query('SELECT code FROM courier_providers WHERE id = $1', [svc.pid])).rows[0].code, serviceCode });
let b; const marks = [];
for (;;) { b = (await call('GET', `/v1/shipments/assign-batch/${q.j.id}`)).j; marks.push([Date.now() - t0, b.done]); if (b.finished_at || Date.now() - t0 > 400_000) break; await new Promise((r) => setTimeout(r, 1000)); }
const ms = Date.now() - t0;
const firstDone = marks.find(([, d]) => d > 0)?.[0] ?? ms;
const calls = Object.fromEntries(Object.entries(fake.stats.calls).map(([k, v]) => [k, v - (before[k] || 0)]).filter(([, v]) => v));
const totalCalls = Object.values(calls).reduce((a, v) => a + v, 0);
console.log('METRIC ' + JSON.stringify({ aggregator: SR ? `shiprocket (fake, ${PER_SECOND} calls/s)` : `lorrigo (fake${fake.mode.perSecond ? `, ${fake.mode.perSecond} calls/s` : ''})`, refused429: fake.stats.tooMany, orders: N, latencyMs: LATENCY, seconds: +(ms / 1000).toFixed(1), perSecond: +(b.assigned / (ms / 1000)).toFixed(1), firstBookedAfterMs: firstDone, assigned: b.assigned, failed: b.failed, peakCallsInFlight: fake.stats.peak, callsPerBooking: +(totalCalls / Math.max(1, b.assigned)).toFixed(2), calls }));

T(`All ${N} orders booked, none failed`, b.assigned === N && b.failed === 0, JSON.stringify({ assigned: b.assigned, failed: b.failed, err: b.results?.find((x) => !x.ok)?.error }));
const rows = (await db.query(`SELECT count(*)::int AS n, count(DISTINCT order_id)::int AS orders, count(DISTINCT awb)::int AS awbs, COALESCE(sum(shipping_charge_paise),0)::bigint AS charged FROM shipments WHERE seller_id = $1`, [sellerId])).rows[0];
T('One shipment per order, every AWB different', rows.n === N && rows.orders === N && rows.awbs === N, JSON.stringify(rows));
const bal = Number((await db.query(`SELECT COALESCE(SUM(CASE WHEN entry_type IN ('credit','release') THEN amount_paise WHEN entry_type IN ('debit','hold') THEN -amount_paise ELSE amount_paise END),0)::bigint AS b FROM wallet_entries WHERE seller_id = $1`, [sellerId])).rows[0].b);
T('Wallet = start - charges (each booking charged exactly once)', bal === startBalance - Number(rows.charged), JSON.stringify([bal, startBalance, rows.charged]));
T('Each order was booked once at the aggregator', fake.stats.shipmentsBooked === N && !fake.stats.repeatShips, JSON.stringify([fake.stats.shipmentsBooked, fake.stats.repeatShips]));
if (SR || fake.mode.perSecond) {
  const share = fake.stats.tooMany / Math.max(1, totalCalls);
  T('The aggregator refused only a small share of the calls (production: 7,119 of ~20,000 refused, plus a storm of read-backs)', share < 0.1, `${fake.stats.tooMany} refused of ${totalCalls} (${(share * 100).toFixed(1)}%)`);
  if (SR) T('No read-back calls after refused bookings (GET /orders/show)', !calls['GET /orders/show/:id'], JSON.stringify(calls));
  if (SR) for (let i = 0; i < 120 && fake.stats.pickupsRequested < N; i++) await new Promise((r) => setTimeout(r, 500)); // the pickup requests follow in the background lane
  if (SR) T('Every booked parcel still got its pickup request', fake.stats.pickupsRequested >= N, `${fake.stats.pickupsRequested} of ${N}`);
}
const minSeconds = Number(process.env.BULK_MAX_SECONDS || 0);
if (minSeconds) T(`Finished within ${minSeconds} s`, ms <= minSeconds * 1000, `${(ms / 1000).toFixed(1)} s`);

console.log(out.join('\n'));
console.log(`\n${out.filter((x) => x.startsWith('PASS')).length}/${out.length} passed`);
fake.close(); await db.end();
process.exit(out.some((x) => x.startsWith('FAIL')) ? 1 : 0);
