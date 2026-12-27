// End-to-end check of COURIER RULES (Settings > Courier rules): the API of the page, and automatic booking following the rules, through the real API and queue.
// Four couriers: Delhivery (Lorrigo), Sprocket and Rocketeer (Shiprocket), and "Not Set Up" whose aggregator has no account here (503). All couriers are FAKE servers.
// Run: node tests/support/runE2e.mjs courierrules
import { createRequire } from 'node:module';
import { startFakeAggregator } from '../support/fakeAggregator.mjs';
import { startFakeShiprocket } from '../support/fakeShiprocket.mjs';
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL }); await db.connect();
const out = []; const T = (n, ok, d = '') => out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : ''));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const lor = (await db.query("SELECT cs.id, cs.external_service_id AS ext, cp.id AS pid FROM courier_services cs JOIN courier_providers cp ON cp.id = cs.provider_id WHERE cs.code = 'delhivery-250-gms'")).rows[0];
await db.query("UPDATE courier_providers SET aggregator = 'lorrigo' WHERE id = $1", [lor.pid]);
const courier = async (code, name, aggregator, ext, days) => {
  const p = (await db.query("INSERT INTO courier_providers (code, name, integration_state, supports_cod, aggregator) VALUES ($1,$2,'live',true,$3) RETURNING id", [code, name, aggregator])).rows[0].id;
  return { pid: p, id: (await db.query("INSERT INTO courier_services (provider_id, code, display_name, service_type, typical_delivery_days, max_delivery_days, external_service_id) VALUES ($1,$2,$3,'surface',$4,$5,$6) RETURNING id", [p, code + '-surface', name + ' Surface', days, days + 2, ext])).rows[0].id };
};
await db.query('UPDATE courier_services SET typical_delivery_days = 4, max_delivery_days = 6 WHERE id = $1', [lor.id]);
const sprocket = await courier('sprocket-test', 'Sprocket', 'shiprocket', '10', 2);
const rocketeer = await courier('rocketeer-test', 'Rocketeer', 'shiprocket', '11', 3);
const notSetUp = await courier('notsetup-test', 'Not Set Up', 'shadowfax-surface', 'x', 1);
const fakeL = startFakeAggregator({ port: 4555, latencyMs: 20, courierIds: [lor.ext] });
const fakeS = startFakeShiprocket({ port: 4666, latencyMs: 20, courierIds: [10, 11] });

const session = async (tag) => {
  let jar = ''; let csrf = '';
  const call = async (m, p, b) => {
    const r = await fetch(API + p, { method: m, headers: { ...(b ? { 'content-type': 'application/json' } : {}), ...(jar ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}) }, body: b ? JSON.stringify(b) : undefined });
    const sc = r.headers.getSetCookie?.() ?? [];
    if (sc.length) { const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2))); for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; } jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || ''); }
    let j = null; try { j = await r.json(); } catch { /* empty */ } return { s: r.status, j };
  };
  const email = `${tag}${Date.now()}@example.com`;
  await call('POST', '/v1/auth/signup', { fullName: 'CR Tester', email, password: 'Str0ng-Passw0rd!x', businessName: `CR ${tag}`, legalName: `CR ${tag}`, phone: '9876543210' });
  await call('POST', '/v1/seller/agreement', {});
  const m = (await db.query('SELECT m.seller_id, m.user_id FROM seller_memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1', [email])).rows[0];
  return { call, sellerId: m.seller_id, userId: m.user_id };
};
const { call, sellerId } = await session('cr');
const wh = await call('POST', '/v1/warehouses', { name: 'Main', warehouseType: 'primary', contactName: 'Owner', phone: '9876543210', addressLine1: '5 Test Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' });
const card = (await db.query(`INSERT INTO rate_cards (seller_id, name, state) VALUES ($1,'CR test','active') RETURNING id`, [sellerId])).rows[0].id;
// Prices: Delhivery 40, Rocketeer 50, Sprocket 60, Not Set Up 10. Days: Not Set Up 1, Sprocket 2, Rocketeer 3, Delhivery 4.
for (const [sid, price] of [[lor.id, 4000], [rocketeer.id, 5000], [sprocket.id, 6000], [notSetUp.id, 1000]]) {
  await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true)`, [sellerId, sid]);
  await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'national',0,500,$3,500,1000)`, [card, sid, price]);
}
await db.query("INSERT INTO wallet_entries (seller_id,entry_type,amount_paise,reference_type,reference_id,idempotency_key,description) VALUES ($1,'credit',5000000,'wallet_recharge','seed',$2,'seed')", [sellerId, 'cr-seed-' + Date.now()]);

const stamp = Date.now().toString().slice(-6); let seq = 0;
const PLACES = { delhi: ['New Delhi', 'Delhi', '110001'], mumbai: ['Mumbai', 'Maharashtra', '400002'], village: ['Someplace', 'WB', '799999'] }; // 799999 is not in the directory
const makeOrder = async ({ to = 'delhi', weightG = 300, cod = false, rupees = 500, side = 100 } = {}) => {
  const i = ++seq; const [city, state, pincode] = PLACES[to];
  const r = await call('POST', '/v1/orders/bulk', { orders: [{ warehouseId: wh.j.id, orderNumber: `CR${stamp}${i}`, paymentMode: cod ? 'cod' : 'prepaid', ...(cod ? { codAmountPaise: rupees * 100 } : {}), customer: { fullName: 'Buyer Name', phone: '9876543210', addressLine1: '12 Road', city, state, pincode }, items: [{ sku: 'S', name: 'Item', quantity: 1, unitPricePaise: rupees * 100, weightG }], package: { weightG, lengthMm: side, widthMm: side, heightMm: side } }] });
  return r.j.results[0].id;
};
const bookedWith = async (id) => (await db.query('SELECT cp.name, s.shipping_charge_paise AS paise FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id WHERE s.order_id = $1', [id])).rows[0];
const auto = async (spec, body = {}) => { const id = await makeOrder(spec); const r = await call('POST', '/v1/shipments/auto-assign', { orderIds: [id], ...body }); return { id, res: r.j.results?.[0], ...(await bookedWith(id)) }; };
const base = { name: 'Rule', weightOp: 'up_to', weightG: 2000, zone: 'pan_india', payment: 'any', valueOp: 'above', valuePaise: 0, couriers: ['Sprocket', 'Rocketeer'], strategy: 'cost', priority: 'medium', active: true };
const add = async (over) => (await call('POST', '/v1/courier-rules', { ...base, ...over }));
const clear = async () => { for (const r of (await call('GET', '/v1/courier-rules')).j.items) await call('DELETE', `/v1/courier-rules/${r.id}`); };

// ---- A. the page's API
const empty = (await call('GET', '/v1/courier-rules')).j;
T('A new seller has no rules, Auto Selection is on and only their own couriers are offered', empty.items.length === 0 && empty.autoSelection === true && empty.couriers.join() === 'Delhivery,Not Set Up,Rocketeer,Sprocket', JSON.stringify(empty));
const made = await add({ name: 'First' });
T('A rule is saved and comes back the same', made.s === 201 && JSON.stringify({ ...(await call('GET', '/v1/courier-rules')).j.items[0], id: 0 }) === JSON.stringify({ id: 0, ...base, name: 'First' }), JSON.stringify(made.j));
await add({ name: 'Low', priority: 'low' }); await add({ name: 'High', priority: 'high' }); await add({ name: 'Second medium' });
T('Rules are listed in the order they are checked: High to Low, older first', (await call('GET', '/v1/courier-rules')).j.items.map((r) => r.name).join() === 'High,First,Second medium,Low');
const off = await call('PUT', `/v1/courier-rules/${made.j.id}`, { active: false });
T('Turning a rule off changes nothing else', off.s === 200 && off.j.active === false && off.j.name === 'First' && off.j.couriers.length === 2);
const bad = {
  'more than 6 couriers': { couriers: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, 'no courier': { couriers: [] }, 'a courier the seller does not have': { couriers: ['Blue Dart'] },
  'the same courier twice': { couriers: ['Sprocket', 'sprocket'] }, 'an empty name': { name: '  ' }, 'zero weight': { weightG: 0 }, 'a state that does not exist': { zone: 'Atlantis' }, 'below zero value': { valueOp: 'below', valuePaise: 0 },
};
for (const [n, over] of Object.entries(bad)) { const r = await add(over); T(`Refused: ${n}`, [400, 422].includes(r.s), `${r.s} ${r.j?.message ?? r.j?.error}`); }
const other = await session('other');
T('Another seller cannot see, change or delete the rule', (await other.call('GET', '/v1/courier-rules')).j.items.length === 0 && (await other.call('PUT', `/v1/courier-rules/${made.j.id}`, { active: true })).s === 404 && (await other.call('DELETE', `/v1/courier-rules/${made.j.id}`)).s === 404);
await db.query("UPDATE seller_memberships SET role = 'operations', permissions = ARRAY['dashboard'] WHERE user_id = $1", [other.userId]).catch((e) => T('employee setup', false, e.message));
T('An employee without shipment access cannot open the rules', (await other.call('GET', '/v1/courier-rules')).s === 403);
await clear();
T('Deleted rules are gone, and every change is in the audit trail', (await call('GET', '/v1/courier-rules')).j.items.length === 0 && (await db.query("SELECT count(DISTINCT action)::int AS n FROM audit_events WHERE seller_id = $1 AND action LIKE 'courier_rule.%'", [sellerId])).rows[0].n === 3);

// ---- B. booking follows the rules
let r = await auto({});
T('No rule: the usual order books (Delhivery, first by name)', r.name === 'Delhivery', JSON.stringify(r));
await add({ name: 'Cost' });
r = await auto({});
T('Lowest cost: the cheaper of the rule\'s couriers books, at the rate card price', r.name === 'Rocketeer' && r.paise === 5000, JSON.stringify(r));
r = await auto({ weightG: 1200 });
T('A heavier parcel is charged base + steps as before', r.name === 'Rocketeer' && r.paise === 7000, JSON.stringify(r));
await add({ name: 'Delhi COD', zone: 'delhi_ncr', payment: 'cod', valuePaise: 40000, strategy: 'speed', priority: 'high' });
r = await auto({ cod: true });
T('A High rule wins over a Medium one; fastest goes first', r.name === 'Sprocket', JSON.stringify(r));
T('...but not for a prepaid order', (await auto({})).name === 'Rocketeer');
T('...nor for another city', (await auto({ to: 'mumbai', cod: true })).name === 'Rocketeer');
T('...nor for an order worth ₹400 or less', (await auto({ cod: true, rupees: 400 })).name === 'Rocketeer');
r = await auto({ weightG: 300, side: 250 }); // 25 cm cube = 3.125 kg volumetric
T('The billed weight decides: a light parcel in a big box is over 2 kg, so no rule fits', r.name === 'Delhivery', JSON.stringify(r));
r = await auto({ cod: true }, { providerCode: 'rocketeer-test', serviceCode: 'rocketeer-test-surface' });
T('A courier chosen by hand is used whatever the rules say', r.name === 'Rocketeer');
const test = (await call('POST', '/v1/courier-rules/test', { weightG: 300, destinationPincode: '110001', paymentMode: 'cod', orderValuePaise: 50000 })).j;
T('Test Rule names the same rule and courier order as booking, with the price', test.rule.name === 'Delhi COD' && test.couriers.map((c) => c.courier).join() === 'Sprocket,Rocketeer' && test.couriers[0].totalWithGst === 70.8, JSON.stringify(test));
await call('PUT', '/v1/courier-rules/auto-selection', { enabled: false });
T('Auto Selection off: the rules are kept but not used', (await auto({ cod: true })).name === 'Delhivery' && (await call('GET', '/v1/courier-rules')).j.items.length === 2 && (await call('GET', '/v1/courier-rules')).j.autoSelection === false);
await call('PUT', '/v1/courier-rules/auto-selection', { enabled: true });
await clear();

// ---- B2. a rule for one state
await add({ name: 'Any', strategy: 'manual' }); await add({ name: 'Maharashtra', zone: 'Maharashtra', strategy: 'manual', couriers: ['Rocketeer'], priority: 'high' }); await add({ name: 'Bengal', zone: 'West Bengal', strategy: 'manual', couriers: ['Rocketeer'], priority: 'high' });
T('Every state and union territory is offered and can be saved', await (async () => { const { states } = (await call('GET', '/v1/courier-rules')).j; let ok = states.length === 36; for (const zone of states) { const r = await add({ zone, active: false }); ok &&= r.s === 201 && r.j.zone === zone; await call('DELETE', `/v1/courier-rules/${r.j.id}`); } return ok; })());
T('A state rule is used for its state', (await auto({ to: 'mumbai' })).name === 'Rocketeer');
T('...and not for another state', (await auto({})).name === 'Sprocket');
T('...and by the customer\'s state when the pincode is not in the directory, however it was typed', (await auto({ to: 'village' })).name === 'Rocketeer');
await clear();

// ---- C. the next courier
await add({ name: 'Manual', strategy: 'manual', couriers: ['Not Set Up', 'Sprocket', 'Delhivery'] });
r = await auto({});
T('A courier whose account is not set up is passed over and the next one books', r.name === 'Sprocket', JSON.stringify(r));
fakeS.mode.maxWeight = { 10: 0.1, 11: 0.1 };
r = await auto({});
T('A courier that refuses the parcel is passed over and the next one in the rule books', r.name === 'Delhivery', JSON.stringify(r));
await clear(); await add({ name: 'Only refusing couriers', strategy: 'manual' });
await db.query('DELETE FROM courier_lane_refusals');
r = await auto({});
T('Every courier of the rule refuses: the usual order still books the parcel', r.name === 'Delhivery', JSON.stringify(r));
fakeS.mode.maxWeight = {}; await db.query('DELETE FROM courier_lane_refusals');
await clear(); await add({ name: 'Lost answer', strategy: 'manual', couriers: ['Delhivery', 'Sprocket'] });
fakeL.mode.loseAnswer = true; fakeL.mode.readsDown = true;
r = await auto({});
T('An unclear answer never tries a second courier', !r.name && r.res?.pending === true, JSON.stringify(r.res));
fakeL.mode.loseAnswer = false; fakeL.mode.readsDown = false;
await clear();

// ---- D. best NDR/RTO record: 20 finished parcels each, Rocketeer (cheaper) failing half of them
const history = async (svc, bad) => {
  for (let i = 0; i < 20; i++) { const id = await makeOrder(); await db.query(`INSERT INTO shipments (seller_id, order_id, provider_id, service_id, awb, chargeable_weight_g, shipping_charge_paise, quote_snapshot, idempotency_key, state) VALUES ($1,$2,$3,$4,$5,300,5000,'{}','history-' || $5,$6)`, [sellerId, id, svc.pid, svc.id, `H${stamp}${seq}`, i < bad ? 'rto' : 'delivered']); await db.query("UPDATE orders SET state = 'booked' WHERE id = $1", [id]); }
};
await add({ name: 'Record', strategy: 'performance' });
T('Best NDR/RTO without a record yet: lowest cost', (await auto({})).name === 'Rocketeer');
await history(rocketeer, 10); await history(sprocket, 1);
T('Best NDR/RTO: the courier with fewer returns goes first although it costs more', (await auto({})).name === 'Sprocket');

// ---- E. the background queue, with a rule changed between two batches
const batch = async (n) => {
  const ids = []; for (let i = 0; i < n; i++) ids.push(await makeOrder());
  const b = (await call('POST', '/v1/shipments/assign-batch', { orderIds: ids })).j.id;
  for (let i = 0; i < 160 && !(await call('GET', `/v1/shipments/assign-batch/${b}`)).j.finished_at; i++) await sleep(250);
  return (await Promise.all(ids.map(bookedWith))).map((x) => x?.name);
};
let names = await batch(8);
T('Several orders at once follow the rule', names.every((n) => n === 'Sprocket'), names.join());
const only = (await call('GET', '/v1/courier-rules')).j.items[0];
await call('PUT', `/v1/courier-rules/${only.id}`, { strategy: 'cost' });
names = await batch(8);
T('A changed rule applies to the very next batch', names.every((n) => n === 'Rocketeer'), names.join());
T('No order has two shipments', (await db.query('SELECT count(*)::int AS n FROM (SELECT order_id FROM shipments WHERE seller_id = $1 GROUP BY order_id HAVING count(*) > 1) x', [sellerId])).rows[0].n === 0);

console.log(out.join('\n'));
console.log(`\n${out.filter((x) => x.startsWith('PASS')).length}/${out.length} passed`);
await db.end(); fakeL.close(); fakeS.close(); process.exit(0);
