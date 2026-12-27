import type { FastifyInstance } from 'fastify';
import { pageOf, pageWithTotal } from '../lib/paging.js';
import { z } from 'zod';
import { db } from '../db/client.js';
import { requireAccountAdmin, requireCommercialAdmin, requirePlatformAdmin } from '../lib/adminAuth.js';
import { IST, pickupMissedSql, pickupPendingSql } from '../lib/metrics.js';

const uuid = z.string().uuid();
// Escape LIKE wildcards so a search for "50%" matches literally.
const escLike = (v: string) => v.replace(/[\\%_]/g, '\\$&');
const sellerState = z.enum(['onboarding', 'active', 'suspended']);
const pageQuery = z.object({
  state: sellerState.optional(),
  search: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

// A seller can only move to the state that's actually a legitimate next step —
// e.g. skipping straight from onboarding to suspended isn't a "suspension,"
// it's a rejection, and should go through a different flow than this one.
const sellerTransitions: Record<string, readonly string[]> = {
  onboarding: ['active', 'suspended'],
  active: ['suspended'],
  suspended: ['active'],
};

const zoneInput = z.object({
  zoneCode: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/),
  destinationPrefix: z.string().trim().regex(/^\d{1,6}$/),
  label: z.string().trim().min(2).max(120),
});

export async function adminOperationsRoutes(app: FastifyInstance) {
  // --- Seller lifecycle -----------------------------------------------
  app.get('/v1/admin/wallets', { preHandler: requirePlatformAdmin }, async (request) => {
    const q = z.object({ search: z.string().trim().max(120).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(request.query);
    return pageWithTotal((t, v) => db.query(t, v),
      `SELECT s.id, s.legal_name, s.nexgo_code, s.state,
        COALESCE(SUM(CASE WHEN w.entry_type IN ('credit','release') THEN w.amount_paise WHEN w.entry_type IN ('debit','hold') THEN -w.amount_paise ELSE w.amount_paise END), 0)::bigint AS balance_paise,
        COUNT(w.id)::int AS entry_count, MAX(w.created_at) AS last_activity_at
       FROM sellers s LEFT JOIN wallet_entries w ON w.seller_id=s.id
       WHERE ($1::text IS NULL OR s.legal_name ILIKE '%' || $1 || '%' OR s.nexgo_code ILIKE '%' || $1 || '%')
       GROUP BY s.id ORDER BY balance_paise ASC, s.legal_name, s.id`,
      [q.search ? escLike(q.search) : null], pageOf(request.query),
    );
  });

  // Pickups pending across all sellers: the same definition as every other pickup figure (lib/metrics.ts). Exact totals, filters and paging (no 500-row cap).
  app.get('/v1/admin/pickups', { preHandler: requirePlatformAdmin }, async (request) => {
    const q = z.object({
      sellerId: uuid.optional(), courier: z.string().trim().max(64).optional(), warehouse: z.string().trim().max(120).optional(),
      age: z.enum(['all', 'missed', 'today', 'yesterday', 'older']).default('all'), q: z.string().trim().max(80).optional(),
      page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(1000).default(50),
    }).parse(request.query);
    const dayStart = `((now() ${IST})::date::timestamp ${IST})`;
    const where = [pickupPendingSql('sh.')]; const params: unknown[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
    if (q.sellerId) add('sh.seller_id = ?', q.sellerId);
    if (q.courier) add('cp.code = ?', q.courier);
    if (q.warehouse) add('w.name = ?', q.warehouse);
    if (q.q) add("(sh.awb ILIKE ? OR o.order_number ILIKE ?)".replace(/\?/g, `$${params.length + 1}`), `%${q.q}%`);
    // The age tab narrows the list only; the headline counts below use the other filters alone.
    const ageClause = q.age === 'missed' ? pickupMissedSql('sh.') : q.age === 'today' ? `sh.booked_at >= ${dayStart}` : q.age === 'yesterday' ? `(sh.booked_at >= ${dayStart} - interval '1 day' AND sh.booked_at < ${dayStart})` : q.age === 'older' ? `sh.booked_at < ${dayStart} - interval '1 day'` : 'true';
    const from = `FROM shipments sh JOIN orders o ON o.id = sh.order_id JOIN sellers s ON s.id = sh.seller_id LEFT JOIN warehouses w ON w.id = o.warehouse_id JOIN courier_providers cp ON cp.id = sh.provider_id`;
    const [rows, sum, sellers, couriers, warehouses] = await Promise.all([
      db.query(`SELECT sh.id, sh.awb, sh.state::text AS state, sh.booked_at, sh.pickup_scheduled_at, sh.pickup_deadline_at, ${pickupMissedSql('sh.')} AS overdue,
                 (EXTRACT(EPOCH FROM now() - sh.booked_at) / 3600)::int AS age_hours, s.id AS seller_id, s.legal_name AS seller_name, w.name AS warehouse_name, o.order_number, cp.code AS courier_code, cp.name AS courier_name,
                 (SELECT e.description FROM shipment_events e WHERE e.shipment_id = sh.id ORDER BY e.occurred_at DESC LIMIT 1) AS last_status
               ${from} WHERE ${where.join(' AND ')} AND ${ageClause} ORDER BY sh.booked_at ASC, sh.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`, params),
      // The headline counts ignore the age filter, so the tabs always show the whole picture for the other filters.
      db.query<{ total: number; missed: number; today: number; yesterday: number; older: number; filtered: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE ${pickupMissedSql('sh.')})::int AS missed, count(*) FILTER (WHERE sh.booked_at >= ${dayStart})::int AS today,
                count(*) FILTER (WHERE sh.booked_at >= ${dayStart} - interval '1 day' AND sh.booked_at < ${dayStart})::int AS yesterday, count(*) FILTER (WHERE sh.booked_at < ${dayStart} - interval '1 day')::int AS older, count(*)::int AS filtered
         ${from} WHERE ${where.join(' AND ')}`, params),
      db.query<{ id: string; name: string }>(`SELECT DISTINCT s.id, s.legal_name AS name ${from} WHERE ${pickupPendingSql('sh.')} ORDER BY 2`),
      db.query<{ code: string; name: string }>(`SELECT DISTINCT cp.code, cp.name ${from} WHERE ${pickupPendingSql('sh.')} ORDER BY 2`),
      db.query<{ name: string }>(`SELECT DISTINCT w.name ${from} WHERE ${pickupPendingSql('sh.')} AND w.name IS NOT NULL ORDER BY 1`),
    ]);
    const c = sum.rows[0];
    return {
      items: rows.rows, page: q.page, pageSize: q.pageSize, total: q.age === 'all' ? c.total : q.age === 'missed' ? c.missed : q.age === 'today' ? c.today : q.age === 'yesterday' ? c.yesterday : c.older,
      summary: { total: c.total, missed: c.missed, today: c.today, yesterday: c.yesterday, older: c.older },
      filters: { sellers: sellers.rows, couriers: couriers.rows, warehouses: warehouses.rows.map((r) => r.name) },
    };
  });

  app.get('/v1/admin/orders', { preHandler: requirePlatformAdmin }, async (request) => {
    const q = z.object({ state: z.enum(['new', 'ready_to_ship', 'booked', 'cancelled']).optional(), orderFlow: z.enum(['forward', 'reverse', 'dropship', 'ship_now']).optional(), sellerId: uuid.optional(), q: z.string().trim().max(120).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(request.query);
    return pageWithTotal((t, v) => db.query(t, v),
      `SELECT o.id, o.order_number, o.order_flow, o.notes, o.state, o.payment_mode, o.subtotal_paise, o.total_weight_g, o.created_at,
              s.legal_name AS seller_name, c.full_name AS customer_name, c.city AS customer_city, c.pincode AS customer_pincode
       FROM orders o JOIN sellers s ON s.id = o.seller_id JOIN customers c ON c.id = o.customer_id
       WHERE ($1::order_state IS NULL OR o.state = $1) AND ($2::text IS NULL OR o.order_flow = $2) AND ($3::uuid IS NULL OR o.seller_id = $3)
         AND ($4::text IS NULL OR o.order_number ILIKE '%' || $4 || '%' OR c.full_name ILIKE '%' || $4 || '%' OR c.phone ILIKE '%' || $4 || '%')
       ORDER BY o.created_at DESC, o.id DESC`,
      [q.state ?? null, q.orderFlow ?? null, q.sellerId ?? null, q.q ? escLike(q.q) : null], pageOf(request.query),
    );
  });

  app.get('/v1/admin/sellers', { preHandler: requirePlatformAdmin }, async (request) => {
    const q = pageQuery.parse(request.query);
    return pageWithTotal((t, v) => db.query(t, v),
      `SELECT s.id, s.legal_name, s.slug, s.nexgo_code, s.state, s.created_at, COALESCE(k.status, 'unsubmitted') AS kyc_status,
              poc.email AS email, poc.full_name AS poc_name,
              (SELECT count(*) FROM orders o WHERE o.seller_id = s.id) AS order_count,
              (SELECT count(*) FROM shipments sh WHERE sh.seller_id = s.id) AS shipment_count
       FROM sellers s
       LEFT JOIN seller_kyc k ON k.seller_id = s.id
       LEFT JOIN LATERAL (SELECT u.email, u.full_name FROM seller_memberships m JOIN users u ON u.id = m.user_id WHERE m.seller_id = s.id ORDER BY (m.role = 'owner') DESC, m.created_at LIMIT 1) poc ON true
       WHERE ($1::seller_state IS NULL OR s.state = $1)
         AND ($2::text IS NULL OR s.legal_name ILIKE '%' || $2 || '%' OR s.nexgo_code ILIKE '%' || $2 || '%' OR poc.email::text ILIKE '%' || $2 || '%')
       ORDER BY s.created_at DESC, s.id DESC`,
      [q.state ?? null, q.search ? escLike(q.search) : null], pageOf(request.query),
    );
  });

  // Every seller's name for the filter dropdowns (they used to know only the newest 100).
  app.get('/v1/admin/seller-options', { preHandler: requirePlatformAdmin }, async () => ({
    items: (await db.query('SELECT id, legal_name, nexgo_code FROM sellers ORDER BY legal_name, id LIMIT 20000')).rows,
  }));

  app.get('/v1/admin/sellers/:sellerId', { preHandler: requirePlatformAdmin }, async (request, reply) => {
    const sellerId = uuid.parse((request.params as { sellerId: string }).sellerId);
    const seller = await db.query('SELECT id, legal_name, slug, state, created_at FROM sellers WHERE id = $1', [sellerId]);
    if (!seller.rows[0]) return reply.code(404).send({ error: 'SELLER_NOT_FOUND' });
    const [kyc, members, wallet, shipments] = await Promise.all([
      db.query('SELECT status, submitted_at, reviewed_at, rejection_reason FROM seller_kyc WHERE seller_id = $1', [sellerId]),
      db.query('SELECT u.full_name, u.email, m.role FROM seller_memberships m JOIN users u ON u.id = m.user_id WHERE m.seller_id = $1 ORDER BY m.created_at', [sellerId]),
      db.query<{ balance_paise: string }>(
        `SELECT COALESCE(SUM(CASE WHEN entry_type IN ('credit','release') THEN amount_paise WHEN entry_type IN ('debit','hold') THEN -amount_paise ELSE amount_paise END),0)::bigint AS balance_paise FROM wallet_entries WHERE seller_id = $1`,
        [sellerId],
      ),
      db.query('SELECT state, count(*)::int AS count FROM shipments WHERE seller_id = $1 GROUP BY state', [sellerId]),
    ]);
    return {
      ...seller.rows[0],
      kyc: kyc.rows[0] ?? { status: 'unsubmitted' },
      members: members.rows,
      walletBalancePaise: Number(wallet.rows[0].balance_paise),
      shipmentsByState: shipments.rows,
    };
  });

  app.post('/v1/admin/sellers/:sellerId/state', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request, reply) => {
    const sellerId = uuid.parse((request.params as { sellerId: string }).sellerId);
    const { state, note } = z.object({ state: sellerState, note: z.string().trim().max(500).optional() }).parse(request.body);
    const current = await db.query<{ state: string }>('SELECT state FROM sellers WHERE id = $1 FOR UPDATE', [sellerId]);
    if (!current.rows[0]) return reply.code(404).send({ error: 'SELLER_NOT_FOUND' });
    if (!sellerTransitions[current.rows[0].state].includes(state)) {
      return reply.code(409).send({ error: 'INVALID_STATE_TRANSITION', from: current.rows[0].state, to: state });
    }
    if (state === 'active' && current.rows[0].state === 'onboarding') {
      const kyc = await db.query<{ status: string }>('SELECT status FROM seller_kyc WHERE seller_id = $1', [sellerId]);
      if (kyc.rows[0]?.status !== 'verified') {
        return reply.code(409).send({ error: 'KYC_NOT_VERIFIED', message: 'A seller cannot be activated before KYC is verified' });
      }
    }
    const result = await db.query('UPDATE sellers SET state = $1::seller_state, updated_at = now() WHERE id = $2 RETURNING id, state', [state, sellerId]);
    await db.query(
      `INSERT INTO audit_events (seller_id, actor_user_id, action, target_type, target_id, request_id, metadata)
       VALUES ($1, $2, 'seller.state_changed', 'seller', $3, $4, $5)`,
      [sellerId, request.adminPrincipal!.userId, sellerId, request.id, JSON.stringify({ from: current.rows[0].state, to: state, note: note ?? null })],
    );
    return result.rows[0];
  });

  // --- Courier zone mapping ---------------------------------------------
  app.get('/v1/admin/courier-zones', { preHandler: requirePlatformAdmin }, async () => {
    const result = await db.query('SELECT * FROM courier_zones ORDER BY zone_code, destination_prefix');
    return { items: result.rows };
  });

  app.post('/v1/admin/courier-zones', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request, reply) => {
    const input = zoneInput.parse(request.body);
    const existing = await db.query('SELECT id FROM courier_zones WHERE destination_prefix = $1', [input.destinationPrefix]);
    if (existing.rows[0]) return reply.code(409).send({ error: 'PREFIX_ALREADY_MAPPED' });
    const result = await db.query(
      'INSERT INTO courier_zones (zone_code, destination_prefix, label, created_by) VALUES ($1,$2,$3,$4) RETURNING *',
      [input.zoneCode, input.destinationPrefix, input.label, request.adminPrincipal!.userId],
    );
    await db.query(
      `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, request_id, metadata)
       VALUES ($1, 'courier.zone.created', 'courier_zone', $2, $3, $4)`,
      [request.adminPrincipal!.userId, result.rows[0].id, request.id, JSON.stringify(input)],
    );
    return reply.code(201).send(result.rows[0]);
  });

  app.delete('/v1/admin/courier-zones/:zoneId', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request, reply) => {
    const zoneId = uuid.parse((request.params as { zoneId: string }).zoneId);
    const result = await db.query('DELETE FROM courier_zones WHERE id = $1 RETURNING id', [zoneId]);
    if (!result.rows[0]) return reply.code(404).send({ error: 'ZONE_RULE_NOT_FOUND' });
    return reply.code(204).send();
  });

  // --- Platform-wide shipment and NDR queues -----------------------------
  // One row per shipment with what operations asks about: pickup date (first courier scan), delivery attempts, customer address,
  // pickup and delivery pincodes, seller (name + NEXGO code) and the NDR reason. The same rows feed the Export button (pageSize up to 1000).
  const SHIPMENT_STATES = ['booked', 'pickup_pending', 'pickup_scheduled', 'in_transit', 'out_for_delivery', 'delivered', 'ndr', 'rto_in_transit', 'rto', 'lost', 'cancelled'] as const;
  app.get('/v1/admin/shipments', { preHandler: requirePlatformAdmin }, async (request) => {
    const q = z.object({
      state: z.enum(SHIPMENT_STATES).optional(),
      sellerId: uuid.optional(),
      providerId: uuid.optional(),
      q: z.string().trim().max(120).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), // booked on or after (India date)
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),   // booked on or before (India date)
      limit: z.coerce.number().int().min(1).max(1000).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(request.query);
    return pageWithTotal((t, v) => db.query(t, v),
      `SELECT sh.id, sh.awb, sh.state, o.payment_mode, o.cod_amount_paise, sh.chargeable_weight_g, sh.shipping_charge_paise, sh.booked_at, sh.delivered_at, sh.provider_id,
              sh.courier_status, sh.courier_status_note,
              cp.name AS courier_name, cp.aggregator, cs.display_name AS service_name,
              oi.product_names, oi.skus, oi.products, oi.quantity, oi.item_list,
              s.id AS seller_id, s.legal_name AS seller_name, s.nexgo_code AS seller_code, o.order_number, o.nexgo_order_id,
              c.full_name AS customer_name, c.phone AS customer_phone,
              concat_ws(', ', NULLIF(c.address_line_1, ''), NULLIF(c.address_line_2, '')) AS customer_address,
              c.city AS customer_city, c.state AS customer_state, c.pincode AS delivery_pincode,
              w.name AS warehouse_name, w.pincode AS pickup_pincode,
              ev.picked_up_at, GREATEST(ev.ofd, COALESCE(n.attempt_number, 0) + CASE WHEN sh.state = 'delivered' AND n.id IS NOT NULL THEN 1 ELSE 0 END)::int AS attempts,
              n.reason_code AS ndr_reason_code, n.reason_detail AS ndr_reason, n.state AS ndr_state
       FROM shipments sh JOIN sellers s ON s.id = sh.seller_id JOIN orders o ON o.id = sh.order_id
       JOIN customers c ON c.id = o.customer_id LEFT JOIN warehouses w ON w.id = o.warehouse_id
       JOIN courier_providers cp ON cp.id = sh.provider_id JOIN courier_services cs ON cs.id = sh.service_id
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS products, COALESCE(sum(quantity), 0)::int AS quantity,
                json_agg(json_build_object('name', name, 'sku', sku, 'quantity', quantity) ORDER BY name) AS item_list,
                string_agg(name, ', ' ORDER BY name) AS product_names,
                string_agg(DISTINCT sku, ', ' ORDER BY sku) AS skus
         FROM order_items WHERE order_id = o.id
       ) oi ON true
       LEFT JOIN ndr_cases n ON n.shipment_id = sh.id
       LEFT JOIN LATERAL (SELECT min(e.occurred_at) FILTER (WHERE e.state IN ('in_transit','out_for_delivery','delivered','ndr','rto','rto_in_transit')) AS picked_up_at,
                                 count(*) FILTER (WHERE e.state = 'out_for_delivery') AS ofd
                          FROM shipment_events e WHERE e.shipment_id = sh.id) ev ON true
       WHERE ($1::shipment_state IS NULL OR sh.state = $1) AND ($2::uuid IS NULL OR sh.seller_id = $2)
         AND ($3::uuid IS NULL OR sh.provider_id = $3)
         AND ($4::text IS NULL OR sh.awb ILIKE '%' || $4 || '%' OR o.order_number ILIKE '%' || $4 || '%' OR o.nexgo_order_id ILIKE '%' || $4 || '%'
              OR c.pincode = $4 OR c.full_name ILIKE '%' || $4 || '%')
         AND ($5::date IS NULL OR sh.booked_at >= ($5::date)::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND ($6::date IS NULL OR sh.booked_at < ($6::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
       ORDER BY sh.booked_at DESC, sh.id DESC`,
      [q.state ?? null, q.sellerId ?? null, q.providerId ?? null, q.q ? escLike(q.q) : null, q.from ?? null, q.to ?? null], pageOf(request.query),
    );
  });

  // Courier filter for All shipments / RTO: only couriers that have shipments (the full list has 170+ services, many with the same name),
  // with the aggregator so "Amazon via Lorrigo" and "Amazon via Shiprocket" can be told apart, and a count per courier.
  app.get('/v1/admin/shipments/couriers', { preHandler: requirePlatformAdmin }, async (request) => {
    const { state } = z.object({ state: z.enum(SHIPMENT_STATES).optional() }).parse(request.query);
    const result = await db.query(
      `SELECT cp.id, cp.name, cp.aggregator, count(*)::int AS shipments
       FROM shipments sh JOIN courier_providers cp ON cp.id = sh.provider_id
       WHERE ($1::shipment_state IS NULL OR sh.state = $1)
       GROUP BY cp.id, cp.name, cp.aggregator ORDER BY count(*) DESC, cp.name`, [state ?? null]);
    return { items: result.rows };
  });

  // --- Global search box (top bar): sellers, AWBs and orders in one call ----
  app.get('/v1/admin/search', { preHandler: requirePlatformAdmin }, async (request) => {
    const { q } = z.object({ q: z.string().trim().min(1).max(120) }).parse(request.query);
    const like = escLike(q);
    const [sellers, shipments, orders] = await Promise.all([
      db.query(`SELECT id, legal_name, nexgo_code FROM sellers WHERE legal_name ILIKE '%' || $1 || '%' OR nexgo_code ILIKE '%' || $1 || '%' ORDER BY legal_name LIMIT 5`, [like]),
      db.query(`SELECT sh.id, sh.awb, sh.state, s.legal_name AS seller_name, cp.name AS courier_name FROM shipments sh JOIN sellers s ON s.id = sh.seller_id JOIN courier_providers cp ON cp.id = sh.provider_id WHERE sh.awb ILIKE '%' || $1 || '%' ORDER BY sh.booked_at DESC LIMIT 5`, [like]),
      db.query(`SELECT o.id, o.order_number, o.state, s.legal_name AS seller_name, c.full_name AS customer_name FROM orders o JOIN sellers s ON s.id = o.seller_id JOIN customers c ON c.id = o.customer_id WHERE o.order_number ILIKE '%' || $1 || '%' OR c.full_name ILIKE '%' || $1 || '%' OR c.phone ILIKE '%' || $1 || '%' ORDER BY o.created_at DESC LIMIT 5`, [like]),
    ]);
    return { sellers: sellers.rows, shipments: shipments.rows, orders: orders.rows };
  });

  // --- Platform-wide pincode blocks: blocked here = blocked for every seller; opened = open for all ----
  app.get('/v1/admin/pincode-blocks', { preHandler: requirePlatformAdmin }, async () => {
    const result = await db.query(
      `SELECT b.pincode, b.note, b.created_at, p.city, p.state FROM platform_pincode_blocks b LEFT JOIN pincodes p ON p.pincode = b.pincode ORDER BY b.created_at DESC, b.pincode LIMIT 5000`);
    return { items: result.rows };
  });

  const pincodeList = z.array(z.string().regex(/^\d{6}$/)).min(1).max(5000);
  app.post('/v1/admin/pincode-blocks', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request) => {
    const input = z.object({ pincodes: pincodeList, note: z.string().trim().max(200).optional() }).parse(request.body);
    const pins = [...new Set(input.pincodes)];
    const result = await db.query(
      `INSERT INTO platform_pincode_blocks (pincode, note, created_by) SELECT p, $1, $2 FROM unnest($3::text[]) AS p ON CONFLICT DO NOTHING RETURNING pincode`,
      [input.note ?? null, request.adminPrincipal!.userId, pins]);
    await db.query(`INSERT INTO audit_events (actor_user_id,action,target_type,target_id,request_id,metadata) VALUES ($1,'platform.pincodes_blocked','pincode','platform',$2,$3)`, [request.adminPrincipal!.userId, request.id, JSON.stringify({ requested: pins.length, added: result.rowCount })]);
    return { added: result.rowCount, requested: pins.length };
  });

  app.post('/v1/admin/pincode-blocks/open', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request) => {
    const input = z.object({ pincodes: pincodeList }).parse(request.body);
    const pins = [...new Set(input.pincodes)];
    const result = await db.query(`DELETE FROM platform_pincode_blocks WHERE pincode = ANY($1::text[])`, [pins]);
    await db.query(`INSERT INTO audit_events (actor_user_id,action,target_type,target_id,request_id,metadata) VALUES ($1,'platform.pincodes_opened','pincode','platform',$2,$3)`, [request.adminPrincipal!.userId, request.id, JSON.stringify({ requested: pins.length, removed: result.rowCount })]);
    return { removed: result.rowCount, requested: pins.length };
  });

  app.get('/v1/admin/ndr', { preHandler: requirePlatformAdmin }, async (request) => {
    const q = z.object({
      state: z.enum(['open', 'reattempt_requested', 'rto_requested', 'resolved']).optional(),
      sellerId: uuid.optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(request.query);
    return pageWithTotal((t, v) => db.query(t, v),
      `SELECT n.id, n.state, n.reason_code, n.reason_detail, n.opened_at, n.resolved_at,
              s.legal_name AS seller_name, sh.awb, o.order_number
       FROM ndr_cases n
       JOIN shipments sh ON sh.id = n.shipment_id
       JOIN orders o ON o.id = sh.order_id
       JOIN sellers s ON s.id = n.seller_id
       WHERE ($1::ndr_state IS NULL OR n.state = $1) AND ($2::uuid IS NULL OR n.seller_id = $2)
       ORDER BY n.opened_at DESC, n.id DESC`,
      [q.state ?? null, q.sellerId ?? null], pageOf(request.query),
    );
  });
}
