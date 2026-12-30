// Order data integrity: a parcel must go to the address typed on ITS order (repeat buyers move house), one order's correction must not touch another, an order number that
// already exists with different content is a conflict (never a silent discard), and an NDR answer is a request to the courier, not a fact. Run through tests/support/runE2e.mjs.
import { createRequire } from 'node:module';
import { startFakeAggregator } from '../support/fakeAggregator.mjs';
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
const db = new pg.Client({ connectionString: (process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd') }); await db.connect();
const out = []; const T = (n, ok, d = '') => { out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : '')); };
const one = async (sql, args) => (await db.query(sql, args)).rows[0];
const svc = await one("SELECT cs.id, cs.code, cs.external_service_id AS ext, cp.code AS pcode, cp.id AS pid FROM courier_services cs JOIN courier_providers cp ON cp.id = cs.provider_id WHERE cp.aggregator = 'lorrigo' AND cs.is_active ORDER BY cs.code LIMIT 1");
const fake = startFakeAggregator({ port: 4555, latencyMs: 10, courierIds: [svc.ext] });
let jar = ''; let csrf = '';
const call = async (m, p, b, extra = {}) => {
  const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}), ...extra }, body: b ? JSON.stringify(b) : undefined });
  const sc = r.headers.getSetCookie?.() ?? [];
  if (sc.length) { const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2))); for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; } jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || ''); }
  let j = null; try { j = await r.json(); } catch { /* empty */ } return { s: r.status, j };
};
const email = `ord${Date.now()}@example.com`;
await call('POST', '/v1/auth/signup', { fullName: 'Ord Tester', email, password: 'Str0ng-Passw0rd!x', businessName: 'Ord Co', legalName: 'Ord Co', phone: '9876543210' });
await call('POST', '/v1/seller/agreement', {});
const sellerId = (await one('SELECT s.id FROM sellers s JOIN seller_memberships m ON m.seller_id = s.id JOIN users u ON u.id = m.user_id WHERE u.email = $1', [email])).id;
const wh = (await call('POST', '/v1/warehouses', { name: 'Main', warehouseType: 'primary', contactName: 'Owner', phone: '9876543210', addressLine1: '5 Test Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' })).j.id;
await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true)`, [sellerId, svc.id]);
const card = (await one(`INSERT INTO rate_cards (seller_id, name, state) VALUES ($1,'Ord','active') RETURNING id`, [sellerId])).id;
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise, rto_base_price_paise, rto_additional_price_paise) VALUES ($1,$2,'national',0,500,5000,500,0,5000,0)`, [card, svc.id]);
await db.query("INSERT INTO wallet_entries (seller_id,entry_type,amount_paise,reference_type,reference_id,idempotency_key,description) VALUES ($1,'credit',5000000,'wallet_recharge','seed',$2,'seed')", [sellerId, 'ord-' + Date.now()]);
const stamp = Date.now().toString().slice(-6);
const body = (n, cust = {}, more = {}) => ({ warehouseId: wh, orderNumber: `OD${stamp}${n}`, paymentMode: 'prepaid', customer: { fullName: 'Asha Rao', phone: '9822200001', addressLine1: '12 Old Street', city: 'Mumbai', state: 'Maharashtra', pincode: '400002', ...cust }, items: [{ sku: 'S', name: 'Item', quantity: 1, unitPricePaise: 50000, weightG: 300 }], package: { weightG: 300, lengthMm: 100, widthMm: 100, heightMm: 100 }, ...more });
const consignee = (id) => one('SELECT c.id, c.full_name, c.address_line_1, c.address_line_2, c.landmark, c.email FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1', [id]);
const NEW = { fullName: 'Ravi Rao', addressLine1: '99 New Tower', addressLine2: 'Flat 4', landmark: 'Near Park' };

// 1. single order: same phone and pincode, different name and address
const o1 = (await call('POST', '/v1/orders', body('1'))).j.id; const o2 = (await call('POST', '/v1/orders', body('2', NEW))).j.id;
let c1 = await consignee(o1); let c2 = await consignee(o2);
T('1. A repeat buyer\'s new order keeps its OWN name and address (not the old one)', c2.full_name === 'Ravi Rao' && c2.address_line_1 === '99 New Tower' && c2.address_line_2 === 'Flat 4' && c2.landmark === 'Near Park', JSON.stringify(c2));
T('1. ...and the first order still has its own', c1.full_name === 'Asha Rao' && c1.address_line_1 === '12 Old Street');
const o3 = (await call('POST', '/v1/orders', body('3'))).j.id;
T('1. The very same details reuse the same customer record (no duplicates)', (await consignee(o3)).id === c1.id);
const whAlt = (await call('POST', '/v1/warehouses', { name: 'Alternate', warehouseType: 'secondary', contactName: 'Owner', phone: '9876543210', addressLine1: '7 Side Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' })).j.id;
let warehouseChange = await call('PATCH', `/v1/orders/${o3}/warehouse`, { warehouseId: whAlt });
T('1. An unshipped order can switch its pickup warehouse', warehouseChange.s === 200 && warehouseChange.j?.warehouseId === whAlt && (await one('SELECT warehouse_id FROM orders WHERE id=$1', [o3])).warehouse_id === whAlt, `${warehouseChange.s} ${JSON.stringify(warehouseChange.j)}`);
warehouseChange = await call('PATCH', `/v1/orders/${o3}/warehouse`, { warehouseId: '00000000-0000-4000-8000-000000000001' });
T('1. A warehouse not owned by the seller cannot be selected', warehouseChange.s === 422 && warehouseChange.j?.code === 'WAREHOUSE_NOT_AVAILABLE', `${warehouseChange.s} ${warehouseChange.j?.code}`);
const trackOrders = await call('GET', '/v1/shipments/list?tab=ready');
T('1. Track returns the order warehouse id for the courier chooser', trackOrders.j?.items?.find((x) => x.id === o3)?.warehouse_id === whAlt);
const rejectedBulkWarehouseChange = await call('PATCH', '/v1/orders/warehouse/bulk', { orderIds: [o1, o3], warehouseId: '00000000-0000-4000-8000-000000000001' });
T('1. A bulk warehouse change refuses an unavailable warehouse without changing any selected order', rejectedBulkWarehouseChange.s === 422 && (await one('SELECT warehouse_id FROM orders WHERE id=$1', [o1])).warehouse_id === wh && (await one('SELECT warehouse_id FROM orders WHERE id=$1', [o3])).warehouse_id === whAlt);
const bulkWarehouseChange = await call('PATCH', '/v1/orders/warehouse/bulk', { orderIds: [o1, o2, o3], warehouseId: whAlt });
const bulkWarehouseRows = await db.query('SELECT warehouse_id FROM orders WHERE id=ANY($1::uuid[])', [[o1, o2, o3]]);
T('1. Bulk chooser warehouse change saves one active warehouse to every selected unshipped order', bulkWarehouseChange.s === 200 && bulkWarehouseChange.j?.updated === 2 && bulkWarehouseRows.rows.length === 3 && bulkWarehouseRows.rows.every((row) => row.warehouse_id === whAlt), `${bulkWarehouseChange.s} ${JSON.stringify(bulkWarehouseChange.j)}`);
// 2. bulk: the same, inside one request and against an existing customer
let r = await call('POST', '/v1/orders/bulk', { orders: [body('4', { phone: '9822200002', addressLine1: 'A Wing 1' }), body('5', { phone: '9822200002', addressLine1: 'B Wing 2', fullName: 'Second Person' }), body('6', NEW), body('7', { phone: '9822200001', addressLine1: 'Third Place 3' })] });
const b = r.j.results.map((x) => x.id); const cs = []; for (const id of b) cs.push(await consignee(id));
T('2. Bulk: two buyers behind one phone each keep their own address; a changed address is kept', r.j.created === 4 && cs[0].address_line_1 === 'A Wing 1' && cs[1].address_line_1 === 'B Wing 2' && cs[1].full_name === 'Second Person' && cs[2].address_line_1 === '99 New Tower' && cs[3].address_line_1 === 'Third Place 3', JSON.stringify(cs.map((x) => x?.address_line_1)));
// 3. what the courier and the label get
const key = () => ({ 'Idempotency-Key': `ord-${Date.now()}-${Math.random().toString(36).slice(2, 12)}` });
for (const id of [o1, o2]) { await call('PATCH', `/v1/orders/${id}/state`, { state: 'ready_to_ship' }); await call('POST', '/v1/shipments/book', { orderId: id, providerCode: svc.pcode, serviceCode: svc.code }, key()); }
warehouseChange = await call('PATCH', `/v1/orders/${o1}/warehouse`, { warehouseId: whAlt });
T('3. Pickup warehouse cannot be changed after a shipment is booked', warehouseChange.s === 409, `${warehouseChange.s} ${warehouseChange.j?.error}`);
const bookedBulkWarehouseChange = await call('PATCH', '/v1/orders/warehouse/bulk', { orderIds: [o1, o3], warehouseId: wh });
T('3. A bulk warehouse change refuses the whole selection if any order is already booked', bookedBulkWarehouseChange.s === 409 && (await one('SELECT warehouse_id FROM orders WHERE id=$1', [o1])).warehouse_id === whAlt && (await one('SELECT warehouse_id FROM orders WHERE id=$1', [o3])).warehouse_id === whAlt);
const sh2 = await one('SELECT id, awb FROM shipments WHERE order_id = $1', [o2]); const sh1 = await one('SELECT id, awb FROM shipments WHERE order_id = $1', [o1]);
r = await call('GET', `/v1/shipments/documents?ids=${sh2?.id}`);
T('3. The label of the second order carries the second address', JSON.stringify(r.j).includes('99 New Tower') && !JSON.stringify(r.j).includes('12 Old Street'), `${r.s}`);
// 4. correcting one order leaves the other alone
const o8 = (await call('POST', '/v1/orders', body('8', { phone: '9822200003' }))).j.id; const o9 = (await call('POST', '/v1/orders', body('9', { phone: '9822200003' }))).j.id;
await call('PATCH', `/v1/orders/${o8}/details`, { customer: { ...body('x', { phone: '9822200003' }).customer, addressLine2: 'Floor 7' }, paymentMode: 'prepaid', codAmountPaise: 0, package: { weightG: 300, lengthMm: 100, widthMm: 100, heightMm: 100 } });
T('4. Correcting only the second address line of one order is saved, and the other order is unchanged', (await consignee(o8)).address_line_2 === 'Floor 7' && (await consignee(o9)).address_line_2 === null, JSON.stringify([(await consignee(o8)).address_line_2, (await consignee(o9)).address_line_2]));
// 5. duplicate order numbers
r = await call('POST', '/v1/orders/bulk', { orders: [body('4', { phone: '9822200002', addressLine1: 'A Wing 1' })] });
T('5. The same order again is recognised as already existing', r.j.existing === 1 && r.j.failed === 0, JSON.stringify(r.j));
r = await call('POST', '/v1/orders/bulk', { orders: [body('4', { phone: '9833300009', fullName: 'Somebody Else', addressLine1: 'Other' }), body('10', { phone: '9822200010' })] });
T('5. The same NUMBER for a different customer is a conflict with a clear message, not a silent discard; the other row is created', r.j.results[0].ok === false && /different/i.test(r.j.results[0].error) && r.j.results[1].ok === true && !r.j.results[1].existing, JSON.stringify(r.j.results));
r = await call('POST', '/v1/orders/bulk', { orders: [body('4', { phone: '9822200002', addressLine1: 'A Wing 1' }, { items: [{ sku: 'S', name: 'Item', quantity: 3, unitPricePaise: 50000, weightG: 300 }] })] });
T('5. The same number with a different amount is a conflict too', r.j.results[0].ok === false && /different/i.test(r.j.results[0].error), JSON.stringify(r.j.results));
// 6. NDR answers
const hook = (awb, status, ts, desc) => call('POST', '/v1/webhooks/lorrigo', { data: { awb, status, tracking_events: [{ status, timestamp: ts, description: desc || status, location: 'Mumbai' }] } }, { 'x-api-key': 'hooktoken-hooktoken-1234' });
const t = (min) => new Date(Date.now() - min * 60000).toISOString();
for (const s of [sh1, sh2]) { await hook(s.awb, 'PICKED_UP', t(90)); await hook(s.awb, 'OUT_FOR_DELIVERY', t(60)); await hook(s.awb, 'NDR', t(50), 'Customer not available'); }
const caseOf = (id) => one('SELECT id, state::text FROM ndr_cases WHERE shipment_id = $1', [id]); const ship = (id) => one('SELECT state::text, rto_initiated_at FROM shipments WHERE id = $1', [id]);
const rtoDebits = async (id) => (await one("SELECT count(*)::int AS n FROM wallet_entries WHERE reference_type = 'shipment_rto' AND reference_id = $1", [id])).n;
r = await call('POST', `/v1/ndr/cases/${(await caseOf(sh1.id)).id}/resolve`, { resolutionAction: 'address_update', newAddress: { addressLine1: 'Corrected House 1', city: 'Mumbai', pincode: '400002' } });
c1 = await consignee(o1); const c3 = await consignee(o3);
T('6. An NDR address correction changes that order only (order 3 of the same buyer keeps its address)', c1.address_line_1 === 'Corrected House 1' && c3.address_line_1 === '12 Old Street', JSON.stringify([c1.address_line_1, c3.address_line_1]));
r = await call('POST', `/v1/ndr/cases/${(await caseOf(sh2.id)).id}/resolve`, { resolutionAction: 'rto' });
let s2 = await ship(sh2.id);
T('6. Asking for RTO is a request: the parcel is not shown as returning and no return freight is charged until the courier turns it round', r.s === 200 && s2.state === 'ndr' && !s2.rto_initiated_at && await rtoDebits(sh2.id) === 0 && (await caseOf(sh2.id)).state === 'rto_requested', JSON.stringify({ ...s2, debits: await rtoDebits(sh2.id), c: (await caseOf(sh2.id)).state }));
await hook(sh2.awb, 'RTO_INITIATED', t(10)); s2 = await ship(sh2.id);
T('6. When the courier starts the return it shows as RTO and the return freight is charged once', s2.state === 'rto' && await rtoDebits(sh2.id) === 1, JSON.stringify({ ...s2, debits: await rtoDebits(sh2.id) }));
await hook(sh2.awb, 'RTO_INITIATED', t(10)); await hook(sh2.awb, 'RTO_IN_TRANSIT', t(5));
T('6. Repeated RTO updates charge nothing more', await rtoDebits(sh2.id) === 1);
// 6b. RTO asked, but the courier delivers after all
const o11 = (await call('POST', '/v1/orders', body('11', { phone: '9822200011' }))).j.id; await call('PATCH', `/v1/orders/${o11}/state`, { state: 'ready_to_ship' }); await call('POST', '/v1/shipments/book', { orderId: o11, providerCode: svc.pcode, serviceCode: svc.code }, key());
const sh3 = await one('SELECT id, awb FROM shipments WHERE order_id = $1', [o11]);
await hook(sh3.awb, 'PICKED_UP', t(90)); await hook(sh3.awb, 'NDR', t(50), 'Refused'); await call('POST', '/v1/ndr/cases/bulk-resolve', { caseIds: [(await caseOf(sh3.id)).id], resolutionAction: 'rto' });
T('6. Bulk RTO behaves the same (request only)', (await ship(sh3.id)).state === 'ndr' && await rtoDebits(sh3.id) === 0, JSON.stringify(await ship(sh3.id)));
await hook(sh3.awb, 'OUT_FOR_DELIVERY', t(20)); await hook(sh3.awb, 'DELIVERED', t(5));
T('6. If the courier delivers it after all it is Delivered, no return freight is ever charged and the case is closed', (await ship(sh3.id)).state === 'delivered' && await rtoDebits(sh3.id) === 0 && (await caseOf(sh3.id)).state === 'resolved', JSON.stringify({ ...(await ship(sh3.id)), c: (await caseOf(sh3.id)).state }));
// 6c. the courier cannot be told about the seller's answer: saved, shown as not sent, retried, sent exactly once
const o15 = (await call('POST', '/v1/orders', body('15', { phone: '9822200015' }))).j.id; await call('PATCH', `/v1/orders/${o15}/state`, { state: 'ready_to_ship' }); await call('POST', '/v1/shipments/book', { orderId: o15, providerCode: svc.pcode, serviceCode: svc.code }, key());
const sh4 = await one('SELECT id, awb FROM shipments WHERE order_id = $1', [o15]); await hook(sh4.awb, 'PICKED_UP', t(90)); await hook(sh4.awb, 'NDR', t(50), 'Customer not available');
const c4 = (await caseOf(sh4.id)).id; fake.mode.ndrDown = true; const sent0 = fake.stats.ndrActions || 0;
r = await call('POST', `/v1/ndr/cases/${c4}/resolve`, { resolutionAction: 'reattempt' });
let sync = await one('SELECT courier_sync, courier_sync_error FROM ndr_cases WHERE id = $1', [c4]);
T('6c. Courier down: the answer is saved and the board says the courier was not told (failed, retrying)', r.s === 200 && r.j?.courier?.status === 'failed' && sync.courier_sync === 'failed' && (await caseOf(sh4.id)).state === 'reattempt_requested', JSON.stringify({ s: r.s, c: r.j?.courier, sync }));
let list = await call('GET', '/v1/ndr/cases?tab=action_requested&page=1&pageSize=50'); const row4 = list.j?.items?.find((x) => x.id === c4);
T('6c. The NDR list carries the courier status so the seller sees it', row4?.courier_sync === 'failed', JSON.stringify(row4?.courier_sync));
fake.mode.ndrDown = false;
const [ra, rb2] = await Promise.all([call('POST', `/v1/ndr/cases/${c4}/courier-retry`, {}), call('POST', `/v1/ndr/cases/${c4}/courier-retry`, {})]);
sync = await one('SELECT courier_sync FROM ndr_cases WHERE id = $1', [c4]);
T('6c. Retry (pressed twice at once): sent, and the courier received the instruction exactly once', sync.courier_sync === 'sent' && (fake.stats.ndrActions || 0) - sent0 === 1 && [ra, rb2].every((x) => x.s === 200), JSON.stringify({ sync, calls: (fake.stats.ndrActions || 0) - sent0, a: ra.j, b: rb2.j }));
r = await call('POST', `/v1/ndr/cases/${c4}/courier-retry`, {});
T('6c. Retrying a sent case sends nothing again', r.j?.courier?.status === 'sent' && (fake.stats.ndrActions || 0) - sent0 === 1);

// 7. things only NEXGO (or the courier) may decide
r = await call('PATCH', `/v1/ndr/${(await caseOf(sh2.id)).id}`, { action: 'rto' }); T('7. The old NDR shortcut that forced parcel states is gone', r.s === 404, `${r.s}`);
const acc = await call('POST', '/v1/bank-accounts', { accountHolderName: 'Ord Person', accountNumber: '123456789012', ifscCode: 'HDFC0001234', bankName: 'HDFC Bank', accountType: 'current' });
r = await call('POST', `/v1/bank-accounts/${acc.j?.id ?? acc.j?.account?.id ?? '00000000-0000-4000-8000-000000000001'}/verify`, { verificationMethod: 'manual' });
T('7. A seller cannot mark their own bank account verified', r.s === 403 || r.s === 404, `${r.s}; account ${acc.s}`);
r = await call('POST', `/v1/shipments/${sh2.id}/label`, {}); T('7. The stub "label" PDF (no address, no barcode) is not offered', r.s >= 400 && r.j?.error === 'CARRIER_LABEL_UNAVAILABLE', `${r.s} ${r.j?.error}`);
// 8. quote and booking agree
await db.query("UPDATE pincodes SET is_active = false WHERE pincode = '400002'");
const o12 = (await call('POST', '/v1/orders', body('12', { phone: '9822200012' }))).j?.id;
if (o12) await call('PATCH', `/v1/orders/${o12}/state`, { state: 'ready_to_ship' });
const q = await call('POST', '/v1/shipping/quotes', { destinationPincode: '400002', pickupPincode: '400001', weightG: 300, paymentMode: 'prepaid', lengthMm: 100, widthMm: 100, heightMm: 100 });
const shipsBefore = fake.stats.shipmentsBooked; r = await call('POST', '/v1/shipments/book', { orderId: o12, providerCode: svc.pcode, serviceCode: svc.code }, key());
T('8. A suspended pincode: no courier is quoted AND booking is refused with the same reason, without asking the courier', q.j.quotes.length === 0 && r.s === 422 && /suspended/i.test(r.j?.error || '') && fake.stats.shipmentsBooked === shipsBefore, `${q.j.quotes?.length} ${r.s} ${r.j?.error}`);
await db.query("UPDATE pincodes SET is_active = true WHERE pincode = '400002'");
await db.query('UPDATE courier_providers SET supports_cod = false WHERE id = $1', [svc.pid]);
const o13 = (await call('POST', '/v1/orders', body('13', { phone: '9822200013' }, { paymentMode: 'cod', codAmountPaise: 50000 }))).j.id; await call('PATCH', `/v1/orders/${o13}/state`, { state: 'ready_to_ship' });
const qc = await call('POST', '/v1/shipping/quotes', { destinationPincode: '400002', pickupPincode: '400001', weightG: 300, paymentMode: 'cod', orderValue: 500, lengthMm: 100, widthMm: 100, heightMm: 100 });
r = await call('POST', '/v1/shipments/book', { orderId: o13, providerCode: svc.pcode, serviceCode: svc.code }, key());
T('8. A courier without COD: not quoted for COD and not bookable for COD', qc.j.quotes.length === 0 && r.s === 422, `${qc.j.quotes?.length} ${r.s} ${r.j?.error}`);
await db.query('UPDATE courier_providers SET supports_cod = true WHERE id = $1', [svc.pid]);
await db.query(`INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise, additional_weight_g, additional_price_paise) VALUES ($1,$2,'within_city',0,500,3000,500,0)`, [card, svc.id]);
await db.query("UPDATE warehouses SET city = 'Bombay' WHERE id = $1", [wh]); // the seller typed another spelling; the pincode says Mumbai
const qz = await call('POST', '/v1/shipping/quotes', { destinationPincode: '400002', pickupPincode: '400001', weightG: 300, paymentMode: 'prepaid', lengthMm: 100, widthMm: 100, heightMm: 100 });
const o14 = (await call('POST', '/v1/orders', body('14', { phone: '9822200014' }))).j.id; await call('PATCH', `/v1/orders/${o14}/state`, { state: 'ready_to_ship' });
r = await call('POST', '/v1/shipments/book', { orderId: o14, providerCode: svc.pcode, serviceCode: svc.code }, key());
const charged = (await one('SELECT shipping_charge_paise::int AS c FROM shipments WHERE order_id = $1', [o14]))?.c;
T('8. The price charged at booking is the price quoted (a city spelled differently on the warehouse changes nothing)', Math.round(qz.j.quotes[0]?.price.total * 100) === charged, `quoted ${qz.j.quotes[0]?.price.total} charged ${charged}`);

// 10. edge cases that hurt operations
// a. the pickup warehouse was switched off after the order was made
const wh2 = (await call('POST', '/v1/warehouses', { name: 'Side', warehouseType: 'secondary', contactName: 'Owner', phone: '9876543210', addressLine1: '7 Side Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' })).j.id;
const o20 = (await call('POST', '/v1/orders', { ...body('20', { phone: '9822200020' }), warehouseId: wh2 })).j.id; await call('PATCH', `/v1/orders/${o20}/state`, { state: 'ready_to_ship' });
await db.query('UPDATE warehouses SET is_active = false WHERE id = $1', [wh2]); const calls20 = fake.stats.calls['POST /orders'] || 0;
r = await call('POST', '/v1/shipments/book', { orderId: o20, providerCode: svc.pcode, serviceCode: svc.code }, key());
T('10a. Warehouse switched off: booking refused with the reason, the courier is not asked', r.s === 422 && r.j?.code === 'WAREHOUSE_INACTIVE' && (fake.stats.calls['POST /orders'] || 0) === calls20, `${r.s} ${r.j?.code}`);
r = await call('POST', '/v1/shipments/auto-assign', { orderIds: [o20] });
T('10a. ...auto-assign stops at the first courier with the same reason (does not try every courier)', r.j?.results?.[0]?.ok === false && /switched off/.test(r.j?.results?.[0]?.error || ''), JSON.stringify(r.j?.results?.[0]));
// b. two "Generate manifests" at once
for (const n of ['21', '22', '23']) { const id = (await call('POST', '/v1/orders', body(n, { phone: `98222000${n}` }))).j.id; await call('PATCH', `/v1/orders/${id}/state`, { state: 'ready_to_ship' }); await call('POST', '/v1/shipments/book', { orderId: id, providerCode: svc.pcode, serviceCode: svc.code }, key()); }
await Promise.all([call('POST', '/v1/manifests/generate', {}), call('POST', '/v1/manifests/generate', {}), call('POST', '/v1/manifests/generate', {})]);
const mf = await one('SELECT count(*)::int m, count(DISTINCT manifest_no)::int u FROM pickup_manifests WHERE seller_id = $1', [sellerId]); const dup = await one('SELECT count(*)::int n FROM (SELECT shipment_id FROM pickup_manifest_items GROUP BY 1 HAVING count(*) > 1) x');
T('10b. Three manifest clicks at once: every manifest number is different and no parcel is on two manifests', mf.m === mf.u && mf.m >= 1 && dup.n === 0, JSON.stringify({ mf, dup }));
// c. the seller answered an NDR, the courier could not be told, then the parcel was delivered: the old instruction is never sent late
const o24 = (await call('POST', '/v1/orders', body('24', { phone: '9822200024' }))).j.id; await call('PATCH', `/v1/orders/${o24}/state`, { state: 'ready_to_ship' }); await call('POST', '/v1/shipments/book', { orderId: o24, providerCode: svc.pcode, serviceCode: svc.code }, key());
const sh5 = await one('SELECT id, awb FROM shipments WHERE order_id = $1', [o24]); await hook(sh5.awb, 'PICKED_UP', t(90)); await hook(sh5.awb, 'NDR', t(50), 'Customer not available');
fake.mode.ndrDown = true; await call('POST', `/v1/ndr/cases/${(await caseOf(sh5.id)).id}/resolve`, { resolutionAction: 'rto' }); fake.mode.ndrDown = false;
await hook(sh5.awb, 'OUT_FOR_DELIVERY', t(20)); await hook(sh5.awb, 'DELIVERED', t(5)); const before5 = fake.stats.ndrActions || 0;
r = await call('POST', `/v1/ndr/cases/${(await caseOf(sh5.id)).id}/courier-retry`, {});
T('10c. Parcel delivered before the courier could be told "return it": nothing is sent late', (fake.stats.ndrActions || 0) === before5 && (await ship(sh5.id)).state === 'delivered' && await rtoDebits(sh5.id) === 0, `${r.s} ${JSON.stringify(r.j)}`);
// d. account suspended while orders wait in the queue
const qIds = []; for (const n of ['25', '26']) { const id = (await call('POST', '/v1/orders', body(n, { phone: `98222000${n}` }))).j.id; await call('PATCH', `/v1/orders/${id}/state`, { state: 'ready_to_ship' }); qIds.push(id); }
await db.query("UPDATE sellers SET state = 'suspended' WHERE id = $1", [sellerId]);
r = await call('POST', '/v1/shipments/book', { orderId: qIds[0], providerCode: svc.pcode, serviceCode: svc.code }, key());
const booked25 = await one('SELECT count(*)::int n FROM shipments WHERE order_id = ANY($1::uuid[])', [qIds]); await db.query("UPDATE sellers SET state = 'active' WHERE id = $1", [sellerId]);
T('10d. Suspended account: nothing is booked (refused, or no session at all)', [401, 403].includes(r.s) && booked25.n === 0, `${r.s} ${r.j?.code}`);

// 11. Track's Clone order / Edit order buttons: clone = a new unshipped copy with a numbered order number, edit = details change until a courier exists
const src = await call('POST', '/v1/orders', body('90', { phone: '9822200090' })); const srcId = src.j.id;
r = await call('POST', `/v1/orders/${srcId}/clone`, {});
T('11a. Clone makes a new order numbered -C1 with the same customer', r.s === 201 && r.j.orderNumber === `OD${stamp}90-C1` && r.j.id !== srcId, `${r.s} ${JSON.stringify(r.j)}`);
const r2 = await call('POST', `/v1/orders/${srcId}/clone`, {}); const r3 = await call('POST', `/v1/orders/${r.j.id}/clone`, {});
T('11b. A second clone is -C2, and cloning a clone does not stack suffixes', r2.j.orderNumber === `OD${stamp}90-C2` && r3.j.orderNumber === `OD${stamp}90-C3`, `${r2.j.orderNumber} ${r3.j.orderNumber}`);
const copy = await one('SELECT o.state::text s, o.payment_mode::text pm, c.phone, (SELECT count(*)::int FROM shipments WHERE order_id=o.id) sh FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=$1', [r.j.id]);
T('11c. The copy is unshipped and keeps the customer and payment mode', copy.sh === 0 && copy.phone === '9822200090' && copy.pm === 'prepaid', JSON.stringify(copy));
r = await call('PATCH', `/v1/orders/${srcId}/details`, { customer: { fullName: 'Asha Edited', phone: '9822200090', addressLine1: '99 New Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, paymentMode: 'cod', codAmountPaise: 25000, package: { weightG: 450, lengthMm: 120, widthMm: 100, heightMm: 80 } });
const edited = await one('SELECT o.payment_mode::text pm, o.cod_amount_paise::int cod, o.total_weight_g w, c.full_name n, c.address_line_1 a FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=$1', [srcId]);
T('11d. Edit changes address, parcel and payment of an order with no courier', r.s === 200 && edited.n === 'Asha Edited' && edited.a === '99 New Road' && edited.pm === 'cod' && edited.cod === 25000 && edited.w === 450, `${r.s} ${JSON.stringify(edited)}`);
// The box-size fix the chooser asks for: a 30x25x5 cm box bills 750 g, editing it to 10x10x5 cm brings the billed weight back to the real 450 g.
await call('PATCH', `/v1/orders/${srcId}/details`, { customer: { fullName: 'Asha Edited', phone: '9822200090', addressLine1: '99 New Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, paymentMode: 'cod', codAmountPaise: 25000, package: { weightG: 150, lengthMm: 300, widthMm: 250, heightMm: 50 } });
const big = await one('SELECT volumetric_weight_g v FROM orders WHERE id=$1', [srcId]);
const qBig = (await call('POST', '/v1/shipping/quotes', { orderId: srcId })).j;
await call('PATCH', `/v1/orders/${srcId}/details`, { customer: { fullName: 'Asha Edited', phone: '9822200090', addressLine1: '99 New Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400002' }, paymentMode: 'cod', codAmountPaise: 25000, package: { weightG: 150, lengthMm: 100, widthMm: 100, heightMm: 50 } });
const small = await one('SELECT volumetric_weight_g v, package_length_mm l FROM orders WHERE id=$1', [srcId]);
const qSmall = (await call('POST', '/v1/shipping/quotes', { orderId: srcId })).j;
T('11f. Editing the box size updates the billed weight and the quote by order id', big.v === 750 && qBig.chargeableWeightG === 750 && small.v === 100 && small.l === 100 && qSmall.chargeableWeightG === 150, JSON.stringify([big, small, qBig.chargeableWeightG, qSmall.chargeableWeightG]));
const other = await one('SELECT c.full_name n FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=$1', [r2.j.id]);
T('11e. Editing one order does not change its clone', other.n === 'Asha Rao', other.n);

// 12. Bulk "Request reattempt" on a mixed selection (as on the NDR board): new cases, one already answered, one at its second attempt
const ndrShips = [];
for (const n of ['31', '32', '33', '34']) { const id = (await call('POST', '/v1/orders', body(n, { phone: `98222000${n}` }))).j.id; await call('PATCH', `/v1/orders/${id}/state`, { state: 'ready_to_ship' }); await call('POST', '/v1/shipments/book', { orderId: id, providerCode: svc.pcode, serviceCode: svc.code }, key()); const s = await one('SELECT id, awb FROM shipments WHERE order_id = $1', [id]); await hook(s.awb, 'PICKED_UP', t(90)); await hook(s.awb, 'NDR', t(50), 'Customer not available'); ndrShips.push(s); }
await call('POST', `/v1/ndr/cases/${(await caseOf(ndrShips[0].id)).id}/resolve`, { resolutionAction: 'reattempt' });
await call('POST', `/v1/ndr/cases/${(await caseOf(ndrShips[1].id)).id}/resolve`, { resolutionAction: 'reattempt' }); await hook(ndrShips[1].awb, 'NDR', t(10), 'Customer refused');
const mixedIds = (await db.query('SELECT id FROM ndr_cases WHERE shipment_id = ANY($1::uuid[])', [ndrShips.map((s) => s.id)])).rows.map((x) => x.id);
r = await call('POST', '/v1/ndr/cases/bulk-resolve', { caseIds: mixedIds, resolutionAction: 'reattempt' });
T('12. Bulk reattempt on a mixed selection answers 200 with a per-case result (no internal error)', r.s === 200 && r.j?.summary?.total === mixedIds.length && r.j.summary.succeeded >= 3, `${r.s} ${JSON.stringify(r.j)}`);

// 13. A courier switched on for the seller but not priced on the current rate card is not offered (the admin removed it from the card)
const svc2 = await one("SELECT cs.id, cs.code FROM courier_services cs JOIN courier_providers cp ON cp.id = cs.provider_id WHERE cp.aggregator = 'lorrigo' AND cs.is_active AND cs.id <> $1 ORDER BY cs.code LIMIT 1", [svc.id]);
await db.query(`INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible) VALUES ($1,$2,'platform','enabled',true,true) ON CONFLICT (seller_id, service_id) DO UPDATE SET state='enabled'`, [sellerId, svc2.id]);
const q13 = await call('POST', '/v1/shipping/quotes', { destinationPincode: '400002', pickupPincode: '400001', weightG: 300 });
const opts13 = await call('GET', '/v1/shipping/courier-options');
const listed = JSON.stringify([q13.j, opts13.j]);
T('13. An unpriced courier is neither quoted, listed as unavailable, nor in the courier dropdowns; the priced one still is', q13.s === 200 && !listed.includes(`"${svc2.code}"`) && opts13.j.items.some((x) => x.service_code === svc.code), listed.slice(0, 400));

// 14. Migration 0096 puts orders the old code split back together, and never when something of them can still ship
{ const split = async (n, { booked = 0, cancelled = 0, clone = false, at = 'now()' } = {}) => {
    const mk = async (suffix, more) => (await call('POST', '/v1/orders', body(`${n}${suffix}`, { phone: `98444000${n}` }, more))).j.id;
    const src = await mk('', { paymentMode: 'cod', codAmountPaise: 35000 }); const num = `OD${stamp}${n}`; const parts = [];
    for (const i of [1, 2]) { const id = await mk(`-S${i}`, {}); parts.push(id);
      if (i <= booked + cancelled) { await call('PATCH', `/v1/orders/${id}/state`, { state: 'ready_to_ship' }); await call('POST', '/v1/shipments/book', { orderId: id, providerCode: svc.pcode, serviceCode: svc.code }, key()); }
      if (i <= cancelled) await call('POST', `/v1/shipments/${(await one('SELECT id FROM shipments WHERE order_id = $1', [id])).id}/cancel`, {}); // below: as data was before 0104, when the cancel also cancelled the order
      if (i <= cancelled) { await db.query('UPDATE shipments SET order_released = false WHERE order_id = $1', [id]); await db.query("UPDATE orders SET state = 'cancelled' WHERE id = $1", [id]); }
      await db.query(`UPDATE orders SET notes = 'Part ${i} of 2 of order ${num}' WHERE id = $1`, [id]); }
    await db.query(`UPDATE orders SET state = 'cancelled', cancelled_at = now(), notes = 'Gift wrap | Split into ${num}-S1, ${num}-S2' WHERE id = $1`, [src]);
    await db.query(`INSERT INTO audit_events (seller_id, action, target_type, target_id, request_id, metadata, created_at) VALUES ($1, 'order.split', 'order', $2, 'test', $3, ${at})`, [sellerId, src, JSON.stringify({ parts: [`${num}-S1`, `${num}-S2`] })]);
    if (clone) await call('POST', `/v1/orders/${src}/clone`, {});
    return { src, parts };
  };
  const all = { unbooked: await split('41'), cancelled: await split('42', { cancelled: 2 }), live: await split('43', { cancelled: 1, booked: 1 }), cloned: await split('44', { clone: true }), old: await split('45', { at: "timestamptz '2026-12-10'" }) };
  const look = async () => Object.fromEntries(await Promise.all(Object.entries(all).map(async ([k, v]) => [k, { src: await one('SELECT state::text st, cod_amount_paise::int cod, notes, cancelled_at FROM orders WHERE id = $1', [v.src]), parts: (await db.query('SELECT state::text st FROM orders WHERE id = ANY($1::uuid[]) ORDER BY order_number', [v.parts])).rows.map((x) => x.st).join() }])));
  const before = await look(); const sql = (await import('node:fs')).readFileSync(new URL('../../src/db/migrations/0096_restore_split_orders.sql', import.meta.url), 'utf8');
  await db.query(sql); const after = await look(); await db.query(sql); const again = await look();
  for (const k of ['unbooked', 'cancelled']) T(`14. Split order with ${k} parts: the original is back in Ready to ship with its full COD and note, and no part is left`, after[k].src.st === 'ready_to_ship' && after[k].src.cod === 35000 && after[k].src.notes === 'Gift wrap' && !after[k].src.cancelled_at && after[k].parts === 'cancelled,cancelled', JSON.stringify(after[k]));
  for (const k of ['live', 'cloned', 'old']) T(`14. Split order (${k}) is left exactly as it was`, JSON.stringify(after[k]) === JSON.stringify(before[k]), JSON.stringify([before[k], after[k]]));
  T('14. ...the live one really had a live parcel', before.live.parts === 'cancelled,booked', before.live.parts);
  T('14. Running the repair twice changes nothing more', JSON.stringify(again) === JSON.stringify(after));
  r = await call('POST', '/v1/shipments/book', { orderId: all.cancelled.src, providerCode: svc.pcode, serviceCode: svc.code }, key());
  T('14. A restored order books as one parcel', r.s === 201 && !!r.j.shipment?.awb, `${r.s} ${JSON.stringify(r.j)}`); }

// Replay an older uploader sending fractional grams, independent of browser normalization.
{
  const long = '12 Market Road ' + 'Garden Colony '.repeat(15) + 'Gate A';
  const batch = Array.from({ length: 140 }, (_, i) => {
    const o = body('DEC' + i, i === 139 ? { addressLine1: long, addressLine2: 'Unit 72' } : {});
    o.channel = 'bulk_upload';
    o.package.weightG = i === 139 ? 300 : i % 2 ? 1.005 * 1000 : 333.75;
    return o;
  });
  const send = async () => {
    const results = [];
    for (let i = 0; i < batch.length; i += 50) {
      const res = await call('POST', '/v1/orders/bulk', { orders: batch.slice(i, i + 50) });
      results.push(...(res.j.results || []));
    }
    return results;
  };
  const saved = await send();
  T('15. All 140 rows save in batches', saved.length === 140 && saved.every(x => x.ok && !x.existing), JSON.stringify(saved.find(x => !x.ok)));
  const rows = (await db.query('SELECT id, total_weight_g FROM orders WHERE seller_id=$1 AND id=ANY($2::uuid[])', [sellerId, saved.map(x => x.id)])).rows;
  const weights = new Map(rows.map(x => [x.id, x.total_weight_g]));
  T('15. Stored weights are whole grams with no duplicate rows', rows.length === 140 && saved.every((x, i) => weights.get(x.id) === Math.round(batch[i].package.weightG)));
  const address = await consignee(saved[139]?.id);
  T('15. No address text lost', address && address.address_line_1 + ' ' + address.address_line_2 === long + ' Unit 72');
  const replay = await send();
  T('15. Re-upload returns identical IDs', replay.length === 140 && replay.every((x, i) => x.existing && x.id === saved[i].id));
  const test = body('FRACTION');
  delete test.package.weightG;
  test.items[0].quantity = 3; test.items[0].weightG = 166.6;
  const mixed = (await call('POST', '/v1/orders/bulk', { orders: [
    test, body('LONG', { addressLine1: 'word '.repeat(90) }),
    body('HEAVY', {}, { package: { ...test.package, weightG: 500000.1 } }),
    body('QTY', {}, { items: [{ ...test.items[0], quantity: 1.2 }] }),
  ] })).j;
  T('15. Bad rows isolated, limits visible, unit weights totaled before rounding', mixed.created === 1 && mixed.failed === 3 && mixed.results[1].error.includes('200') && (await one('SELECT total_weight_g FROM orders WHERE id=$1', [mixed.results[0].id]))?.total_weight_g === 500);
  const assigned = await call('POST', '/v1/shipments/auto-assign', { orderIds: [saved[0]?.id, saved[139]?.id], providerCode: svc.pcode, serviceCode: svc.code });
  T('15. Both decimal and long address orders get AWBs from the simulated courier', assigned.j.results?.length === 2 && assigned.j.results.every(x => x.ok && x.awb), JSON.stringify(assigned.j));
}

console.log(out.join('\n')); console.log(`\n${out.filter((x) => x.startsWith('PASS')).length}/${out.length} passed`);
await db.end(); fake.close(); process.exit(0);
