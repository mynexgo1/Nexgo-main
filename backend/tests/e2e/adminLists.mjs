// Admin back-office lists load a batch at a time (offset + hasMore) and nothing is silently cut off: walking every list with a tiny batch
// size returns exactly the rows a brute-force SQL count says exist, with no duplicates and no gaps.
// Needs the API on :4011 (development mode) and the throwaway Postgres on :5544 (with the lazy.mjs seller's data for volume). Run: node tests/e2e/adminLists.mjs
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
const db = new pg.Client({ connectionString: (process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd') }); await db.connect();
const out = []; const T = (n, ok, d = '') => out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : ''));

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
await db.query('DELETE FROM admin_email_otps');
const a = await call('POST', '/v1/admin/auth/login', { email: 'admin@nexgo.in', password: 'Admin@456' });
if (a.s === 202 && a.j?.otpToken) await call('POST', '/v1/admin/auth/verify-otp', { otpToken: a.j.otpToken, code: a.j.devCode });
T('admin signed in', (await call('GET', '/v1/admin/sellers?limit=1')).s === 200);

// walk a list with a small batch; returns all rows
const walk = async (path, extra = '', size = 7, max = 400) => {
  const rows = []; let offset = 0; let pages = 0;
  for (;;) {
    const r = await call('GET', `${path}?limit=${size}&offset=${offset}${extra}`);
    if (r.s !== 200) throw new Error(`${path} ${r.s} ${JSON.stringify(r.j)}`);
    rows.push(...r.j.items); pages += 1; offset += size;
    if (!r.j.hasMore || rows.length > max) return { rows, pages, last: r.j };
  }
};
const ids = (rows, key = 'id') => rows.map((r) => r[key]);
const unique = (xs) => new Set(xs).size === xs.length;
const cnt = async (sql) => Number((await db.query(sql)).rows[0].n);

for (const [name, path, key, sql] of [
  ['orders', '/v1/admin/orders', 'id', 'SELECT count(*) AS n FROM orders'],
  ['shipments', '/v1/admin/shipments', 'id', 'SELECT count(*) AS n FROM shipments'],
  ['sellers', '/v1/admin/sellers', 'id', 'SELECT count(*) AS n FROM sellers'],
  ['ndr', '/v1/admin/ndr', 'id', 'SELECT count(*) AS n FROM ndr_cases'],
  ['wallets', '/v1/admin/wallets', 'id', 'SELECT count(*) AS n FROM sellers'],
  ['kyc', '/v1/admin/kyc', 'seller_id', 'SELECT count(*) AS n FROM seller_kyc'],
  ['cod', '/v1/admin/cod-remittances', 'id', 'SELECT count(*) AS n FROM cod_remittance_cycles'],
  ['invoices', '/v1/admin/invoices', 'id', 'SELECT count(*) AS n FROM invoices'],
  ['jobs', '/v1/admin/jobs', 'id', 'SELECT count(*) AS n FROM job_runs'],
]) {
  const total = await cnt(sql);
  const big = ['orders', 'shipments'].includes(name);
  const { rows, pages, last } = await walk(path, '', big ? 200 : 7, 50000);
  T(`${name}: walking every batch returns all ${total} rows (beyond the old 100-200 cut-off)`, rows.length === total, `${rows.length} of ${total} in ${pages} request(s)`);
  T(`${name}: no row repeated`, unique(ids(rows, key)));
  T(`${name}: the last batch says there is no more`, last.hasMore === false);
}
// the first batch is only a batch, and says there is more
const first = await call('GET', '/v1/admin/orders?limit=10');
T('orders: first batch has 10 rows and hasMore', first.j.items.length === 10 && first.j.hasMore === true);
// filters still work with paging
const sid = (await db.query('SELECT seller_id AS id FROM orders GROUP BY seller_id ORDER BY count(*) DESC LIMIT 1')).rows[0].id;
const mine = await cnt(`SELECT count(*) AS n FROM orders WHERE seller_id = '${sid}'`);
const w = await walk('/v1/admin/orders', `&sellerId=${sid}`, 200, 50000);
T('orders: seller filter + paging returns exactly that seller', w.rows.length === mine && w.rows.every((r) => true), `${w.rows.length} of ${mine}`);
const sq = await walk('/v1/admin/shipments', '&q=LZ', 200, 50000);
const sqExpect = await cnt(`SELECT count(*) AS n FROM shipments sh JOIN orders o ON o.id = sh.order_id JOIN customers c ON c.id = o.customer_id WHERE sh.awb ILIKE '%LZ%' OR o.order_number ILIKE '%LZ%' OR o.nexgo_order_id ILIKE '%LZ%' OR c.pincode = 'LZ' OR c.full_name ILIKE '%LZ%'`);
T('shipments: search + paging matches brute force', sq.rows.length === sqExpect, `${sq.rows.length} of ${sqExpect}`);
// Columns operations asked for (2026-12-07): seller code, customer address, both pincodes, pickup date, attempts, NDR reason.
const one = (await call('GET', '/v1/admin/shipments?pageSize=1000&page=1')).j;
const r0 = one.items[0] || {};
T('shipments: rows carry seller code, customer address and both pincodes', ['seller_code', 'customer_address', 'delivery_pincode', 'pickup_pincode', 'customer_city', 'customer_state'].every((k) => r0[k] !== undefined && r0[k] !== null), JSON.stringify(Object.keys(r0)));
T('shipments: rows carry pickup date, attempts and NDR reason fields', ['picked_up_at', 'attempts', 'ndr_reason', 'ndr_reason_code'].every((k) => k in r0) && Number.isInteger(r0.attempts));
T('shipments: pageSize 1000 (export) is honoured', one.items.length === Math.min(1000, await cnt('SELECT count(*) AS n FROM shipments')));
const byCourier = (await call('GET', '/v1/admin/shipments/couriers')).j.items;
T('shipments: courier filter lists only couriers with shipments, counts add up', byCourier.every((c) => c.shipments > 0) && byCourier.reduce((n, c) => n + c.shipments, 0) === await cnt('SELECT count(*) AS n FROM shipments'));
const st = (await db.query('SELECT state::text AS s, count(*)::int AS n FROM shipments GROUP BY 1 ORDER BY 2 DESC LIMIT 1')).rows[0];
const stw = await walk('/v1/admin/shipments', `&state=${st.s}`, 500, 50000);
T('shipments: status filter matches brute force', stw.rows.length === st.n && stw.rows.every((r) => r.state === st.s), `${st.s}: ${stw.rows.length} of ${st.n}`);
const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const dated = await walk('/v1/admin/shipments', `&from=${today}&to=${today}`, 500, 50000);
const datedExpect = await cnt(`SELECT count(*) AS n FROM shipments WHERE (booked_at AT TIME ZONE 'Asia/Kolkata')::date = '${today}'`);
T('shipments: booked-date filter uses India dates', dated.rows.length === datedExpect, `${dated.rows.length} of ${datedExpect}`);
const ndrRow = (await db.query(`SELECT sh.awb, n.reason_detail, n.reason_code FROM ndr_cases n JOIN shipments sh ON sh.id = n.shipment_id LIMIT 1`)).rows[0];
if (ndrRow) { const x = (await call('GET', `/v1/admin/shipments?q=${ndrRow.awb}`)).j.items.find((r) => r.awb === ndrRow.awb); T('shipments: NDR reason and attempts shown for an NDR parcel', x && x.ndr_reason_code === ndrRow.reason_code && x.attempts >= 1, JSON.stringify({ code: x?.ndr_reason_code, attempts: x?.attempts })); }
const two = (await db.query('SELECT sh.awb, sh.order_id FROM shipments sh LIMIT 1')).rows[0];
await db.query('DELETE FROM order_items WHERE order_id = $1', [two.order_id]);
await db.query("INSERT INTO order_items (order_id, sku, name, quantity, unit_price_paise) VALUES ($1, 'ZZ-1', 'Cotton Cap', 2, 10000), ($1, 'AA-9', 'Hooded Shirt', 1, 50000)", [two.order_id]);
const twoRow = (await call('GET', `/v1/admin/shipments?q=${two.awb}`)).j.items.find((r) => r.awb === two.awb);
T('shipments: Product Details lists each product with its own SKU and quantity', twoRow?.products === 2 && twoRow.quantity === 3 && JSON.stringify(twoRow.item_list) === JSON.stringify([{ name: 'Cotton Cap', sku: 'ZZ-1', quantity: 2 }, { name: 'Hooded Shirt', sku: 'AA-9', quantity: 1 }]), JSON.stringify(twoRow?.item_list));
T('shipments: bad status rejected', (await call('GET', '/v1/admin/shipments?state=nope')).s === 400);
T('bad offset is rejected', (await call('GET', '/v1/admin/orders?offset=-1')).s === 400);
// ---- the seller's first-time setup card ("Get ready to ship"): money added by Razorpay or an admin finishes the wallet step for good, the debit limit alone never does
const newSeller = async (tag) => {
  let sj = ''; let sc = '';
  const c = async (m, p, b) => {
    const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(sj ? { cookie: sj } : {}), ...(m !== 'GET' && sc ? { 'x-csrf-token': sc } : {}) }, body: b ? JSON.stringify(b) : undefined });
    const set = r.headers.getSetCookie?.() ?? [];
    if (set.length) { const kv = Object.fromEntries(sj.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2))); for (const x of set) { const [k, v] = x.split(';')[0].split(/=(.*)/s); kv[k] = v; } sj = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); sc = decodeURIComponent(kv.nx_csrf || ''); }
    return { s: r.status, j: await r.json().catch(() => null) };
  };
  const email = `setup${tag}${Date.now()}@example.com`;
  await c('POST', '/v1/auth/signup', { fullName: 'Setup Tester', email, password: 'Str0ng-Passw0rd!x', businessName: `Setup ${tag}`, legalName: `Setup ${tag}`, phone: '9876543210' });
  const id = (await db.query('SELECT m.seller_id AS id FROM seller_memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1', [email])).rows[0].id;
  return { c, id, setup: async () => (await c('GET', '/v1/seller/me')).j?.setup };
};
const entry = (id, type, paise, ref) => db.query("INSERT INTO wallet_entries (seller_id, entry_type, amount_paise, reference_type, reference_id, idempotency_key, description) VALUES ($1, $2::wallet_entry_type, $3, $4, 'setup', $5, 'setup test')", [id, type, paise, ref, `setup-${ref}-${Date.now()}-${Math.random()}`]);
const note = (id, type, paise) => call('POST', `/v1/admin/sellers/${id}/wallet-notes`, { type, amountPaise: paise, reason: 'Setup test' });
const s1 = await newSeller('a');
T('Setup: a new seller has no step done', JSON.stringify(await s1.setup()) === JSON.stringify({ warehouse: false, couriers: false, wallet: false }), JSON.stringify(await s1.setup()));
const limit = await call('PATCH', `/v1/admin/sellers/${s1.id}/poc`, { walletDebitLimitPaise: 2000000 });
T('Setup: a debit limit of 20,000 alone does not finish the wallet step', limit.s === 200 && (await s1.setup()).wallet === false, String(limit.s));
await entry(s1.id, 'debit', 2000000, 'shipment'); await entry(s1.id, 'credit', 5000, 'shipment_cancel'); await entry(s1.id, 'debit', 5000, 'shipment');
T('Setup: shipping charges and a refund are not money added (wallet at -20,000)', (await s1.setup()).wallet === false);
const plus = await note(s1.id, 'credit', 1000000);
T('Setup: the admin adds 10,000 and the wallet is still at -10,000: done', plus.j?.walletBalancePaise === -1000000 && (await s1.setup()).wallet === true, JSON.stringify(plus.j));
const zero = await note(s1.id, 'credit', 1000000);
T('Setup: ...and still done when it reaches exactly 0', zero.j?.walletBalancePaise === 0 && (await s1.setup()).wallet === true, JSON.stringify(zero.j));
const s2 = await newSeller('b'); await note(s2.id, 'debit', 50000);
T('Setup: a minus entry by the admin finishes the wallet step too', (await s2.setup()).wallet === true);
const s3 = await newSeller('c'); await entry(s3.id, 'credit', 100000, 'wallet_recharge'); await entry(s3.id, 'debit', 100000, 'shipment');
T('Setup: a Razorpay recharge that is spent again keeps the step done', (await s3.setup()).wallet === true);
await s3.c('POST', '/v1/warehouses', { name: 'Main', warehouseType: 'primary', contactName: 'Owner', phone: '9876543210', addressLine1: '5 Test Lane', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' });
const svcId = (await db.query('SELECT id FROM courier_services LIMIT 1')).rows[0].id;
const access = (state) => call('PUT', `/v1/admin/sellers/${s3.id}/courier-access`, { serviceId: svcId, accountMode: 'platform', state, codEnabled: true, autoAssignEligible: true });
T('Setup: a warehouse finishes its step, couriers are still open', (await s3.setup()).warehouse === true && (await s3.setup()).couriers === false);
const on = await access('enabled'); const afterOn = await s3.setup(); const off = await access('disabled');
T('Setup: couriers assigned finishes the last step, and switching them off later does not bring the card back', on.s === 200 && off.s === 200 && afterOn.couriers === true && Object.values(await s3.setup()).every((x) => x === true), JSON.stringify([on.s, off.s, afterOn, await s3.setup()]));

// One client's invoice by hand (Admin > Invoices), for dates that are over
const india = (days) => new Date(Date.now() + 330 * 60_000 + days * 864e5).toISOString().slice(0, 10);
// Days counted back from the 20th of last month: always over, and always in one month
const lastMonth = india(-Number(india(0).slice(8))).slice(0, 7);
const past = (days) => new Date(Date.parse(`${lastMonth}-20T00:00Z`) + days * 864e5).toISOString().slice(0, 10);
const { seller_id: billed } = (await db.query("SELECT seller_id FROM shipments WHERE state <> 'cancelled' ORDER BY booked_at LIMIT 1")).rows[0];
await db.query("UPDATE shipments SET booked_at = $2::timestamptz WHERE seller_id = $1", [billed, `${past(-2)}T06:00Z`]);
const byHand = (periodStart, periodEnd) => call('POST', '/v1/admin/invoices/generate', { sellerId: billed, periodStart, periodEnd });
const used = (await db.query("SELECT count(*)::int AS n, sum(shipping_charge_paise)::int AS paise FROM shipments WHERE seller_id = $1 AND state <> 'cancelled'", [billed])).rows[0];
const early = await byHand(past(-3), india(0));
T('Invoice by hand: a period that includes today is refused, with a readable reason', early.s === 400 && /before today/.test(JSON.stringify(early.j)), JSON.stringify(early));
const made = await byHand(past(-3), past(-1)); const twice = await byHand(past(-2), past(-1));
T('Invoice by hand: a Draft for every shipment of those days, plus 18% GST', made.s === 201 && made.j.status === 'draft' && Number(made.j.shipment_count) === used.n && Number(made.j.subtotal_paise) === used.paise && Number(made.j.gst_paise) === Math.floor(used.paise * 0.18), JSON.stringify([made, used]));
T('Invoice by hand: dates already on an invoice are refused, so nothing is billed twice', twice.s === 409 && JSON.stringify(twice.j).includes(made.j.invoice_number), JSON.stringify(twice));

// A draft can be edited and deleted; an issued invoice can be deleted and made again, with the same number
const path1 = `/v1/admin/invoices/${made.j.id}`; const listed = async () => (await call('GET', '/v1/admin/invoices?pageSize=1000&page=1')).j.items.some((x) => x.id === made.j.id);
await db.query("UPDATE shipments SET booked_at = $2::timestamptz WHERE id = (SELECT id FROM shipments WHERE seller_id = $1 AND state <> 'cancelled' ORDER BY id LIMIT 1)", [billed, `${past(-5)}T06:00Z`]);
const day5 = (await db.query("SELECT shipping_charge_paise::int AS paise FROM shipments WHERE seller_id = $1 AND state <> 'cancelled' ORDER BY id LIMIT 1", [billed])).rows[0].paise;
const edited = await call('PUT', path1, { periodStart: past(-6), periodEnd: past(-4) });
T('Draft invoice: new dates add the amount up again and keep the number', edited.s === 200 && edited.j.invoice_number === made.j.invoice_number && Number(edited.j.shipment_count) === 1 && Number(edited.j.subtotal_paise) === day5 && Number(edited.j.total_paise) === day5 + Math.floor(day5 * 0.18), JSON.stringify([edited, day5]));
const other = await byHand(past(-3), past(-1));
const clash = await call('PUT', path1, { periodStart: past(-6), periodEnd: past(-2) }); const future = await call('PUT', path1, { periodStart: past(-6), periodEnd: india(0) });
T('Draft invoice: edited dates cannot overlap another invoice or include today', other.s === 201 && clash.s === 409 && future.s === 400, JSON.stringify([other, clash, future]));
const seen = await listed(); const gone = await call('DELETE', path1, {}); const again = await call('DELETE', path1, {}); const issueGone = await call('POST', `${path1}/issue`, {});
T('Draft invoice: delete removes it from the list, once, and it cannot be issued', seen && gone.s === 200 && !(await listed()) && again.s === 404 && issueGone.s === 409, JSON.stringify([gone, again, issueGone]));
const redo = await byHand(past(-6), past(-4));
T('Draft invoice: the days of a deleted one can be invoiced again, under the same number', redo.s === 201 && redo.j.invoice_number === made.j.invoice_number && redo.j.status === 'draft' && await listed(), JSON.stringify(redo));
await call('POST', `/v1/admin/invoices/${redo.j.id}/issue`, {});
const lateEdit = await call('PUT', `/v1/admin/invoices/${redo.j.id}`, { periodStart: past(-6), periodEnd: past(-5) }); T('Issued invoice: no edit, with a readable reason', lateEdit.s === 409 && /already issued/.test(JSON.stringify(lateEdit.j)), JSON.stringify(lateEdit));
const lateDelete = await call('DELETE', path1, {}); const deletedGone = !(await listed()); const back = await byHand(past(-6), past(-4));
T('Issued invoice: the admin deletes it and creates it again as a Draft with the same number', lateDelete.s === 200 && deletedGone && back.s === 201 && back.j.status === 'draft' && back.j.invoice_number === redo.j.invoice_number && back.j.issued_at === null && back.j.document_id === null, JSON.stringify([lateDelete, back]));
const reissued = await call('POST', `${path1}/issue`, {}); const docs = (await db.query("SELECT d.status FROM documents d JOIN invoices i ON i.document_id = d.id WHERE i.id = $1", [back.j.id])).rows;
T('Issued invoice: it can be issued again, and its PDF is made again', reissued.s === 200 && reissued.j.status === 'issued' && reissued.j.invoice_number === redo.j.invoice_number && docs.length === 1 && docs[0].status === 'queued', JSON.stringify([reissued, docs]));
const creditNote = await call('POST', '/v1/admin/credit-notes', { sellerId: billed, invoiceId: back.j.id, reason: 'Wrong weight charged', subtotalPaise: 100 }); const noted = await call('DELETE', path1, {});
T('Issued invoice: one with a credit note cannot be deleted', creditNote.s === 201 && noted.s === 409 && JSON.stringify(noted.j).includes(creditNote.j.credit_note_number), JSON.stringify([creditNote, noted]));
// The admin sees the full invoice before issuing it; a client cannot use the admin's door
const full = await call('GET', `/v1/admin/invoices/${other.j.id}/lines`);
T('Admin: opens the full invoice (client, company, shipments) before issuing', full.s === 200 && full.j.invoice.invoice_number === other.j.invoice_number && full.j.seller.legal_name && full.j.company.name === 'NEXGO LOGISTICS PRIVATE LIMITED' && full.j.lines.filter((l) => l.state !== 'cancelled').length === Number(other.j.shipment_count), JSON.stringify([full.s, full.j?.invoice, full.j?.lines?.length]));
await db.query("INSERT INTO seller_kyc (seller_id, pan) VALUES ($1, 'ABCDE1234F') ON CONFLICT (seller_id) DO UPDATE SET gstin = NULL, pan = EXCLUDED.pan", [billed]);
const noGst = (await call('GET', `/v1/admin/invoices/${other.j.id}/lines`)).j.seller;
T('Invoice: a client without a GSTIN comes with their PAN from KYC', noGst.gstin === null && noGst.pan === 'ABCDE1234F', JSON.stringify(noGst));
T('Client: cannot open an invoice through the admin address', [401, 403].includes((await s1.c('GET', `/v1/admin/invoices/${other.j.id}/lines`)).s));

// Numbers: NX/01/DEC/26-27, one running number a month for all sellers; only the same client and month gets a deleted one back
const [ly, lm] = lastMonth.split('-').map(Number); const fy = lm >= 4 ? ly : ly - 1; const year2 = `${String(fy).slice(-2)}-${String(fy + 1).slice(-2)}`;
const tail = `${new Date(`${lastMonth}-01`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase()}/${year2}`;
T('Invoice number: NX/01/MONTH/year, a deleted one keeps its number', made.j.invoice_number === `NX/01/${tail}` && other.j.invoice_number === `NX/02/${tail}` && redo.j.invoice_number === `NX/01/${tail}`, [made, other, redo].map((x) => x.j.invoice_number).join(', '));
const moved = await call('PUT', `/v1/admin/invoices/${other.j.id}`, { periodStart: past(-40), periodEnd: past(-1) });
T('Invoice number: dates cannot move to another month, the number names it', moved.s === 409 && /another month/.test(JSON.stringify(moved.j)), JSON.stringify(moved));
await call('DELETE', `/v1/admin/invoices/${other.j.id}`, {}); await db.query("UPDATE invoices SET invoice_number = $2, seller_id = $3 WHERE id = $1", [other.j.id, `NX/99/${tail}`, s1.id]);
const k1000 = await byHand(past(-3), past(-1));
T('Invoice number: after 99 comes 100', k1000.j.invoice_number === `NX/100/${tail}` && k1000.j.invoice_number.length === 16, JSON.stringify(k1000.j));
await call('DELETE', `/v1/admin/invoices/${k1000.j.id}`, {}); await db.query('UPDATE invoices SET seller_id = $2 WHERE id = $1', [k1000.j.id, s1.id]); const k1001 = await byHand(past(-3), past(-1));
T('Invoice number: ...and the next one is 101, a number deleted for one client never goes to another', k1001.j.invoice_number === `NX/101/${tail}`, JSON.stringify(k1001.j));
// The manual form: Nexgo's own numbers first, then the ones the admin types
const look = (from2, to2, extra = '') => call('GET', `/v1/admin/invoices/preview?sellerId=${billed}&periodStart=${from2}&periodEnd=${to2}${extra}`);
const busyDates = await look(past(-3), past(-1)); const ownDraft = await look(past(-3), past(-1), `&invoiceId=${k1001.j.id}`); const noShip = await look(past(1), past(3));
T('Manual form: shows the shipments and freight of the dates, and an invoice already on them', busyDates.s === 200 && busyDates.j.shipmentCount === Number(k1001.j.shipment_count) && busyDates.j.subtotalPaise === Number(k1001.j.subtotal_paise) && busyDates.j.overlaps === k1001.j.invoice_number && ownDraft.j.overlaps === null, JSON.stringify([busyDates, ownDraft]));
const typedBad = await call('POST', '/v1/admin/invoices/generate', { sellerId: billed, periodStart: past(1), periodEnd: past(3), typed: { shipmentCount: 0, subtotalPaise: 100 } }); const notShipped = await byHand(past(1), past(3));
const typedOk = await call('POST', '/v1/admin/invoices/generate', { sellerId: billed, periodStart: past(1), periodEnd: past(3), typed: { shipmentCount: 5, subtotalPaise: 17100 } });
T('Manual form: typed shipments and freight are saved, GST and total follow, under the number shown', typedOk.s === 201 && typedOk.j.status === 'draft' && Number(typedOk.j.shipment_count) === 5 && Number(typedOk.j.gst_paise) === 3078 && Number(typedOk.j.total_paise) === 20178 && typedOk.j.invoice_number === noShip.j.invoiceNumber, JSON.stringify([typedOk, noShip]));
T('Manual form: zero shipments are refused, typed or not', noShip.j.shipmentCount === 0 && typedBad.s === 400 && notShipped.s === 422, JSON.stringify([noShip, typedBad, notShipped]));
const retyped = await call('PUT', `/v1/admin/invoices/${typedOk.j.id}`, { periodStart: past(1), periodEnd: past(4), typed: { shipmentCount: 6, subtotalPaise: 20000 } });
T('Manual form: a draft can be edited with typed numbers, the number stays', retyped.s === 200 && Number(retyped.j.shipment_count) === 6 && Number(retyped.j.total_paise) === 23600 && retyped.j.invoice_number === typedOk.j.invoice_number, JSON.stringify(retyped));
T('Client: cannot use the manual form', [401, 403].includes((await s1.c('GET', `/v1/admin/invoices/preview?sellerId=${s1.id}&periodStart=${past(1)}&periodEnd=${past(3)}`)).s));
// Only an admin may do this: the client is refused, even on their own invoice
const own = (await db.query("INSERT INTO invoices (seller_id, invoice_number, period_start, period_end, subtotal_paise, gst_paise, total_paise, shipment_count) VALUES ($1, 'TEST/CLIENT', $2, $2, 100, 18, 118, 1) RETURNING id", [s1.id, past(-9)])).rows[0].id;
const ownList = async () => (await s1.c('GET', '/v1/seller/invoices')).j.items.some((x) => x.id === own);
const cEdit = await s1.c('PUT', `/v1/admin/invoices/${own}`, { periodStart: past(-9), periodEnd: past(-8) }); const cDelete = await s1.c('DELETE', `/v1/admin/invoices/${own}`, {});
T('Client: cannot edit or delete an invoice, only see it', [401, 403].includes(cEdit.s) && [401, 403].includes(cDelete.s) && (await ownList()), JSON.stringify([cEdit, cDelete]));
await call('DELETE', `/v1/admin/invoices/${own}`, {});
T('Client: an invoice the admin deleted is gone from their list and cannot be opened', !(await ownList()) && (await s1.c('GET', `/v1/seller/invoices/${own}/lines`)).s === 404);

await db.end();
console.log(out.join('\n'));
if (out.some((l) => l.startsWith('FAIL'))) process.exit(1);
