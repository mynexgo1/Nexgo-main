import type { FastifyInstance, FastifyRequest } from 'fastify';
import { BOOKING_PAUSED } from '../lib/sellerSafeError.js';
import { CONFIRMING } from '../lib/assignQueue.js';
import { z } from 'zod';
import { withSellerTransaction } from '../db/client.js';
import { audit } from '../lib/audit.js';
import { requireOnboarded } from '../lib/onboarding.js';
import { requireSeller } from './seller.js';
import { READY_SQL } from './shipments.js';
import { workerHealth } from '../lib/workerHealth.js';

/**
 * Queue courier assignment instead of doing it inside the request:
 *   POST /v1/shipments/assign-batch        queue up to 5,000 orders; answers at once with the batch id
 *   GET  /v1/shipments/assign-batch/:id    progress (+ per-order results once finished)
 *   GET  /v1/shipments/assign-batch/active the seller's unfinished batch, if any (so Track can show progress after a refresh)
 * The booking itself runs in the worker (lib/assignQueue.ts) through the same assignOneOrder() the old request used.
 */
const MAX_ORDERS = 5000; // the same as "select all": one batch, so the progress counts to the real total
const uuid = z.string().uuid();
const code = z.string().regex(/^[a-z0-9-]{2,64}$/);

function principal(request: FastifyRequest) {
  if (!request.principal) throw Object.assign(new Error('Authentication required'), { statusCode: 401 });
  return request.principal;
}

// `paused` = orders waiting because courier booking is paused (they book by themselves when it resumes).
const progressSql = `SELECT b.id, b.total, b.created_at, b.finished_at,
    count(*) FILTER (WHERE i.state = 'queued' AND i.error = '${BOOKING_PAUSED.replace(/'/g, "''")}')::int AS paused,
    count(*) FILTER (WHERE i.state = 'queued' AND i.error = '${CONFIRMING.replace(/'/g, "''")}')::int AS confirming,
    count(*) FILTER (WHERE i.state = 'ok')::int AS assigned, count(*) FILTER (WHERE i.state = 'failed')::int AS failed,
    count(*) FILTER (WHERE i.state = 'running')::int AS running, count(*) FILTER (WHERE i.state = 'queued')::int AS queued,
    (SELECT i2.error FROM assign_batch_items i2 WHERE i2.batch_id = b.id AND i2.state = 'failed' ORDER BY i2.finished_at LIMIT 1) AS first_error
  FROM assign_batches b LEFT JOIN assign_batch_items i ON i.batch_id = b.id WHERE b.seller_id = $1`;

export async function assignBatchRoutes(app: FastifyInstance) {
  app.post('/v1/shipments/assign-batch', { preHandler: [requireSeller, requireOnboarded('ship')] }, async (request, reply) => {
    const input = z.object({ orderIds: z.array(uuid).min(1).max(MAX_ORDERS), providerCode: code.optional(), serviceCode: code.optional() }).parse(request.body);
    const p = principal(request);
    const ids = [...new Set(input.orderIds)];
    let notReady: string[] = []; let notQueued: { id: string; reason: string; awb?: string; courier?: string }[] = []; // every requested order that is NOT waiting for a courier after this call, with the reason
    const created = await withSellerTransaction(p.sellerId, async (client) => {
      // Only this seller's orders that still have no courier.
      const found = await client.query<{ id: string; ready: boolean; state: string; shipped: boolean; awb: string | null; courier: string | null; ship_state: string | null }>(
        `SELECT o.id, o.state::text AS state, ${READY_SQL} AS ready, (sh.id IS NOT NULL) AS shipped, sh.awb, cp.name AS courier, sh.state::text AS ship_state
           FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN shipments sh ON sh.order_id = o.id AND NOT sh.order_released LEFT JOIN courier_providers cp ON cp.id = sh.provider_id WHERE o.seller_id = $1 AND o.id = ANY($2::uuid[]) ORDER BY o.id FOR UPDATE OF o`, [p.sellerId, ids]);
      const eligible = { rows: found.rows.filter((r) => !r.shipped && ['new', 'ready_to_ship'].includes(r.state)) };
      const known = new Set(found.rows.map((r) => r.id));
      notQueued = [
        ...ids.filter((x) => !known.has(x)).map((x) => ({ id: x, reason: 'Order not found.' })),
        ...found.rows.filter((r) => r.shipped || !['new', 'ready_to_ship'].includes(r.state)).map((r) => (r.shipped && r.ship_state !== 'cancelled' ? { id: r.id, reason: 'This order already has a courier.', awb: r.awb ?? undefined, courier: r.courier ?? undefined } : { id: r.id, reason: r.state === 'booked' ? 'This order already has a courier.' : `This order is ${r.state}.` })),
        ...eligible.rows.filter((r) => !r.ready).map((r) => ({ id: r.id, reason: 'Order details are incomplete. Fix it in Track > Ready to ship, then assign again.' })),
      ];
      // Incomplete orders are NOT queued (the booking would refuse them anyway): they come back as `notReady` so the seller can fix them (ORD-004).
      notReady = eligible.rows.filter((r) => !r.ready).map((r) => r.id);
      eligible.rows = eligible.rows.filter((r) => r.ready);
      if (!eligible.rows.length) return { batchId: null as string | null, queued: 0 };
      const batch = await client.query<{ id: string }>(
        `INSERT INTO assign_batches (seller_id, created_by, provider_code, service_code, total) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [p.sellerId, p.userId, input.providerCode ?? null, input.serviceCode ?? null, eligible.rows.length]);
      const batchId = batch.rows[0].id;
      // An order already waiting in another batch is skipped (unique index), so a double click never books twice.
      const inserted = await client.query(
        `INSERT INTO assign_batch_items (batch_id, seller_id, order_id) SELECT $1, $2, x FROM unnest($3::uuid[]) AS x ON CONFLICT DO NOTHING`,
        [batchId, p.sellerId, eligible.rows.map((r) => r.id)]);
      const queued = inserted.rowCount ?? 0;
      if (!queued) { await client.query('DELETE FROM assign_batches WHERE id = $1', [batchId]); return { batchId: null, queued: 0 }; }
      if (queued !== eligible.rows.length) await client.query('UPDATE assign_batches SET total = $2 WHERE id = $1', [batchId, queued]);
      await audit(client, { sellerId: p.sellerId, actorUserId: p.userId, action: 'shipment.assign_batch_queued', targetType: 'assign_batch', targetId: batchId, requestId: request.id, metadata: { orders: queued, courier: input.providerCode ?? 'by priority list' } });
      return { batchId, queued };
    });
    const skipped = ids.length - created.queued;
    // A unique active item already owns these orders. Do not report them as failures or zero successful assignments.
    const alreadyQueued = skipped - notQueued.length;
    return reply.code(created.batchId ? 202 : 200).send({ id: created.batchId, queued: created.queued, skipped, alreadyQueued, notReady: notReady.length, notReadyIds: notReady, notQueued, workerDelayed: !(await workerHealth()).alive });
  });

  app.get('/v1/shipments/assign-batch/active', { preHandler: requireSeller }, async (request) => {
    const p = principal(request);
    return withSellerTransaction(p.sellerId, async (client) => {
      const r = await client.query(`${progressSql} AND b.finished_at IS NULL GROUP BY b.id ORDER BY b.created_at DESC LIMIT 1`, [p.sellerId]);
      return { batch: r.rows[0] ? { ...r.rows[0], stalled: !(await workerHealth()).alive } : null };
    });
  });

  app.get('/v1/shipments/assign-batch/:id', { preHandler: requireSeller }, async (request, reply) => {
    const id = uuid.parse((request.params as { id: string }).id);
    const p = principal(request);
    return withSellerTransaction(p.sellerId, async (client) => {
      const r = await client.query(`${progressSql} AND b.id = $2 GROUP BY b.id`, [p.sellerId, id]);
      if (!r.rows[0]) return reply.code(404).send({ error: 'BATCH_NOT_FOUND' });
      const batch = r.rows[0];
      const health = await workerHealth();
      // Return settled rows when the browser stops polling, including partially paused batches.
      const results = batch.finished_at || ((batch.paused + batch.confirming) > 0 && !batch.running && batch.paused + batch.confirming >= batch.queued) || !health.alive
        ? (await client.query<{ order_id: string; state: string; awb: string | null; courier: string | null; error: string | null }>(
            `SELECT order_id, state, awb, courier, error FROM assign_batch_items WHERE batch_id = $1 AND state IN ('ok', 'failed')`, [id])).rows
            .map((x) => ({ orderId: x.order_id, ok: x.state === 'ok', awb: x.awb ?? undefined, courier: x.courier ?? undefined, error: x.error ?? undefined }))
        : undefined;
      return { ...batch, done: batch.assigned + batch.failed, results, stalled: !batch.finished_at && !health.alive };
    });
  });
}
