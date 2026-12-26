// Weight disputes imported from the aggregator (Lorrigo GET /billing/disputes, served here by a tiny fake on :4555).
// Hand-worked money: the seller is charged on THEIR rate card, not the courier's amount; RTO parcels also pay the return-leg difference;
// a courier "lost" debits once, "won" debits nothing, a seller's own accept is not charged twice when the courier later settles.
// Run through the runner: npm run test:e2e weight
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
const db = new pg.Client({ connectionString: (process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd') }); await db.connect();
const out = []; const T = (n, ok, d = '') => out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : ''));
const gross = (p) => p + Math.round((p * 1800) / 10000); // wallet debits carry 18% GST on top of the freight
const client = () => { let jar = '', csrf = ''; return async (m, p, b) => { const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.getSetCookie?.() ?? []; if (sc.length) { const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2))); for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; } jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || ''); } let j = null; try { j = await r.json(); } catch { /* empty */ } return { s: r.status, j }; }; };

// ---- fake Lorrigo: only the disputes list
let disputes = [];
const fake = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.startsWith('/billing/disputes')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ success: true, data: disputes, pagination: { total: disputes.length, page: 1, limit: 100, totalPages: 1 } })); }
  res.writeHead(404); res.end('{}');
}).listen(4555);
const dispute = (ref, awb, status, orig, final, fwd = 0, rto = 0) => ({ id: 'id-' + ref, dispute_id: ref, status, original_weight: orig, final_weight: final, courier_charged_weight: final, forward_excess_amount: fwd, rto_excess_amount: rto, dispute_raised_at: new Date().toISOString(), deadline_date: new Date(Date.now() + 7 * 86400000).toISOString(), order: { shipment: { awb } } });

// ---- seller, warehouse, a Lorrigo courier with a rate card, and a second service with no rate row
const seller = client(); const email = `wt${Date.now()}@example.com`;
await seller('POST', '/v1/auth/signup', { fullName: 'Weight Tester', email, password: 'Str0ng-Passw0rd!x', businessName: 'Weight Co', legalName: 'Weight Co', phone: '9876543210' });
await seller('POST', '/v1/seller/agreement', {});
const sellerId = (await db.query('SELECT m.seller_id FROM seller_memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1', [email])).rows[0].seller_id;
const wh = await seller('POST', '/v1/warehouses', { name: 'Main', warehouseType: 'primary', contactName: 'Owner', phone: '9876543210', addressLine1: '5 Test Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' });
await db.query("UPDATE courier_providers SET aggregator = 'lorrigo' WHERE code = 'delhivery' AND aggregator IS NULL");
const prov = (await db.query("SELECT cp.id AS pid, cs.id AS sid FROM courier_providers cp JOIN courier_services cs ON cs.provider_id = cp.id WHERE cp.aggregator = 'lorrigo' LIMIT 1")).rows[0];
const flat = (await db.query("INSERT INTO courier_services (provider_id, code, display_name, service_type, service_provider) VALUES ($1, 'wt-flat-' || floor(random()*1e9)::text, 'Flat 250 gms', 'surface', 'Lorrigo') RETURNING id", [prov.pid])).rows[0].id;
const noRate = (await db.query("INSERT INTO courier_services (provider_id, code, display_name, service_type, service_provider) VALUES ($1, 'wt-norate-' || floor(random()*1e9)::text, 'No rate row', 'surface', 'Lorrigo') RETURNING id", [prov.pid])).rows[0].id;
// Rate card: 500 g base Rs 40, every further 500 g Rs 30; return leg base Rs 35, every further 500 g Rs 25. A second slab from 2 kg must not be used below 2 kg.
const card = (await db.query("INSERT INTO rate_cards (seller_id, name, state, effective_from) VALUES ($1, 'Weight test', 'active', now() - interval '1 day') RETURNING id", [sellerId])).rows[0].id;
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise, rto_base_price_paise, rto_additional_price_paise)
  VALUES ($1,$2,'within_city',0,500,4000,500,3000,3500,2500), ($1,$2,'within_city',2000,2000,99900,500,99900,99900,99900)`, [card, prov.sid]);
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'within_city',0,250,5500,250,0)`, [card, flat]);
const snap = { zone: 'within_city', price: { transportPaise: 4000, rtoPaise: 7500 } }; // what booking charged at 500 g: forward Rs 40, forward + return Rs 75
const stamp = Date.now().toString().slice(-6); let n = 0;
const ship = async (state, serviceId = prov.sid, snapshot = snap) => {
  n += 1; const ord = await seller('POST', '/v1/orders', { warehouseId: wh.j.id, orderNumber: `WT${stamp}${n}`, paymentMode: 'prepaid', customer: { fullName: 'Buyer', phone: '9876543210', addressLine1: '12 Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, items: [{ sku: 'S', name: 'Item', quantity: 1, unitPricePaise: 50000, weightG: 500 }], package: { weightG: 500, lengthMm: 100, widthMm: 100, heightMm: 100 } });
  const awb = `WT${stamp}${n}`;
  const id = (await db.query(`INSERT INTO shipments (seller_id,order_id,provider_id,service_id,awb,provider_shipment_id,chargeable_weight_g,shipping_charge_paise,quote_snapshot,idempotency_key,destination_pincode,destination_city,state,booked_at)
    VALUES ($1,$2,$3,$4,$5,$6,500,4000,$7,$8,'400002','Mumbai',$9::shipment_state,now() - interval '2 hours') RETURNING id`, [sellerId, ord.j.id, prov.pid, serviceId, awb, 'ps' + awb, JSON.stringify(snapshot), `wt-key-${awb}-padding-padding`, state])).rows[0].id;
  return { id, awb };
};
const A = await ship('delivered'); const F = await ship('delivered', flat, { zone: 'within_city', price: { transportPaise: 5500, rtoPaise: 11000 } }); const B = await ship('rto'); const C = await ship('delivered'); const E = await ship('delivered', noRate);

// ---- admin session
const admin = client();
await db.query("DELETE FROM admin_email_otps WHERE user_id = (SELECT id FROM users WHERE email = 'admin@nexgo.in')");
const first = await admin('POST', '/v1/admin/auth/login', { email: 'admin@nexgo.in', password: 'Admin@456' });
const signedIn = await admin('POST', '/v1/admin/auth/verify-otp', { otpToken: first.j.otpToken, code: first.j.devCode });
T('Admin signs in', signedIn.s === 200, String(signedIn.s));
const sync = () => admin('POST', '/v1/admin/weight-disputes/sync', {});
const row = async (s) => (await db.query('SELECT status::text AS status, declared_weight_g AS d, billed_weight_g AS b, additional_charge_paise AS extra, charge_basis AS basis, courier_extra_paise AS courier, external_ref FROM weight_disputes WHERE shipment_id = $1', [s.id])).rows[0];
const debits = async (s) => (await db.query("SELECT count(*)::int AS n, COALESCE(sum(amount_paise),0)::int AS paise FROM wallet_entries w JOIN weight_disputes wd ON wd.id::text = w.reference_id::text WHERE w.reference_type = 'weight_dispute' AND wd.shipment_id = $1", [s.id])).rows[0];

// 1. import
disputes = [
  dispute('LSW-A', A.awb, 'PENDING', 0.5, 1, 97.35),            // 1 kg on our card: Rs 40 + 1 x Rs 30 = Rs 70 -> seller extra Rs 30 (not the courier's Rs 97.35)
  dispute('LSW-B', B.awb, 'PENDING', 0.5, 1.5, 120, 80),        // returned: forward 40+2x30=100 (+60); return leg 35+2x25=85 vs 35 (+50) -> Rs 110
  dispute('LSW-C', C.awb, 'NON_DISPUTE', 0.5, 0.5),             // weights match: nothing
  dispute('LSW-D', 'NOT-A-NEXGO-AWB', 'PENDING', 0.5, 1, 50),   // another account's parcel: not ours
  dispute('LSW-E', E.awb, 'PENDING', 0.5, 1, 97.35),            // no rate row for this courier: the courier's amount is used, and marked so
  dispute('LSW-F', F.awb, 'PENDING', 0.25, 1, 97.35),           // flat price, Rs 0 per extra weight: the seller owes nothing, the courier still holds Rs 97.35 from NEXGO
];
let r = await sync();
T('Sync reads 6 courier disputes: 4 new, 1 skipped, 1 not ours', r.s === 200 && r.j.read === 6 && r.j.created === 4 && r.j.skipped === 1 && r.j.unmatched === 1, JSON.stringify(r.j));
const f = await row(F);
T('The flat-priced one is reported as a NEXGO cost (1 dispute, Rs 97.35) AND shown to the seller: open, 250 g -> 1000 g, extra Rs 0', r.j.courierOnlyCount === 1 && r.j.courierOnlyPaise === 9735 && f?.status === 'open' && f.d === 250 && f.b === 1000 && f.extra === 0 && f.courier === 9735, JSON.stringify({ n: r.j.courierOnlyCount, paise: r.j.courierOnlyPaise, f }));
let a = await row(A); let b = await row(B); const e = await row(E);
T('A: open, 500 g -> 1000 g, seller extra Rs 30 from the rate card (courier holds Rs 97.35)', a?.status === 'open' && a.d === 500 && a.b === 1000 && a.extra === 3000 && a.basis === 'rate_card' && a.courier === 9735 && a.external_ref === 'LSW-A', JSON.stringify(a));
T('B (returned): forward Rs 60 + return leg Rs 50 = Rs 110', b?.extra === 11000 && b.basis === 'rate_card', JSON.stringify(b));
T('C (no discrepancy) creates nothing', !(await row(C)));
T('E (no rate row): the courier amount Rs 97.35, marked as such', e?.extra === 9735 && e.basis === 'courier_amount', JSON.stringify(e));
const list = await seller('GET', '/v1/weight-disputes?group=pending');
T('The seller sees 4 pending disputes (the Rs 0 one included)', list.s === 200 && list.j.total === 4, JSON.stringify(list.j?.total));
const notes = (await db.query("SELECT count(*)::int AS n FROM seller_notifications WHERE seller_id = $1 AND kind = 'weight'", [sellerId])).rows[0].n;
T('The seller got one notification per new dispute', notes === 4, String(notes));
const st = await seller('GET', '/v1/weight-disputes/stats');
T('The page counters (stats) read 4 needing action and Rs 237.35 on hold', st.s === 200 && Number(st.j.open_count) === 4 && Number(st.j.total_held_paise) === 23735, JSON.stringify(st.j).slice(0, 200));
r = await sync();
T('Syncing again creates nothing new and still reports the Rs 0 one as a NEXGO cost', r.j.created === 0 && r.j.settled === 0 && r.j.courierOnlyCount === 1 && r.j.courierOnlyPaise === 9735, JSON.stringify(r.j));

// 2. the seller disputes A, accepts E
if (!(await row(A))) { console.log(out.join('\n')); console.log('\nstopped: no dispute was created for A'); process.exit(1); }
const aId = (await db.query('SELECT id FROM weight_disputes WHERE shipment_id = $1', [A.id])).rows[0].id;
const eId = (await db.query('SELECT id FROM weight_disputes WHERE shipment_id = $1', [E.id])).rows[0].id;
const d1 = await seller('POST', `/v1/weight-disputes/${aId}/action`, { action: 'dispute', sellerNotes: 'Packed at 150 g, photo attached' });
T('Seller disputes A', d1.s === 200 && d1.j.status === 'disputed', JSON.stringify(d1.j).slice(0, 120));
const d2 = await seller('POST', `/v1/weight-disputes/${eId}/action`, { action: 'accept' });
T('Seller accepts E and pays Rs 97.35 + 18% GST once', d2.s === 200 && (await debits(E)).paise === gross(9735) && (await debits(E)).n === 1, JSON.stringify(await debits(E)));

// 3. the courier settles: A won (back to 500 g), B lost, E lost (already accepted)
disputes = [dispute('LSW-A', A.awb, 'RESOLVED', 0.5, 0.5), dispute('LSW-B', B.awb, 'CLOSED', 0.5, 1.5, 120, 80), dispute('LSW-E', E.awb, 'CLOSED', 0.5, 1, 97.35), dispute('LSW-F', F.awb, 'CLOSED', 0.25, 1, 97.35)];
r = await sync();
a = await row(A); b = await row(B);
T('A won: nothing debited', a.status === 'won' && (await debits(A)).n === 0, JSON.stringify({ a, d: await debits(A) }));
T('B lost: Rs 110 + 18% GST debited once', b.status === 'lost' && (await debits(B)).paise === gross(11000) && (await debits(B)).n === 1, JSON.stringify({ b, d: await debits(B) }));
T('F (Rs 0 on the rate card) lost at the courier: closed, nothing debited', (await row(F)).status === 'lost' && (await debits(F)).n === 0, JSON.stringify({ f: await row(F), d: await debits(F) }));
T('E stays accepted and is not charged a second time', (await row(E)).status === 'accepted' && (await debits(E)).n === 1, JSON.stringify(await debits(E)));
await sync();
T('Another sync after settling debits nothing more', (await debits(B)).n === 1 && (await debits(E)).n === 1);
const hist = (await db.query('SELECT count(*)::int AS n FROM weight_dispute_history WHERE dispute_id = $1', [aId])).rows[0].n;
T('A has its history: raised, disputed by the seller, won', hist === 3, String(hist));

// 4. another seller sees none of them
const other = client(); const oe = `wt2${Date.now()}@example.com`;
await other('POST', '/v1/auth/signup', { fullName: 'Other', email: oe, password: 'Str0ng-Passw0rd!x', businessName: 'Other Co', legalName: 'Other Co', phone: '9876543211' });
const ol = await other('GET', '/v1/weight-disputes');
T('Another seller sees no disputes', ol.s === 200 && ol.j.total === 0, JSON.stringify(ol.j?.total));
const peek = await other('GET', `/v1/weight-disputes/${aId}`);
T("Another seller cannot open this seller's dispute", peek.s === 404, String(peek.s));

console.log(out.join('\n'));
console.log(`\n${out.filter((x) => x.startsWith('PASS')).length}/${out.length} passed`);
fake.close(); await db.end();
process.exit(out.some((x) => x.startsWith('FAIL')) ? 1 : 0);
