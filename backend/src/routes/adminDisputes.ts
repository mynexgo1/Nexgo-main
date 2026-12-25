import { pageOf, pageWithTotal } from '../lib/paging.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, withTransaction } from '../db/client.js';
import { audit } from '../lib/audit.js';
import { requireAccountAdmin, requirePlatformAdmin } from '../lib/adminAuth.js';
import { notify } from '../lib/notify.js';
import { applyCourierDispute, debitOnce, syncWeightDisputes } from '../lib/weightDisputeSync.js';

// Admin side of weight management: the platform sees every seller's discrepancy and records the courier's decision.
//   won  -> the courier withdrew the extra charge; nothing is debited (the seller was never charged).
//   lost -> the extra charge stands; it is debited from the seller's wallet once (same idempotency key as "accept").
export async function adminDisputeRoutes(app: FastifyInstance) {
  app.get('/v1/admin/weight-disputes', { preHandler: requirePlatformAdmin }, async (request) => {
    const q = z.object({
      status: z.enum(['open', 'disputed', 'accepted', 'won', 'lost', 'withdrawn']).optional(), q: z.string().trim().max(80).optional(), sellerId: z.string().uuid().optional(),
      page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(1000).default(10),
    }).parse(request.query);
    const where: string[] = []; const params: unknown[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
    if (q.status) add('wd.status = ?::dispute_status_enum', q.status);
    if (q.sellerId) add('wd.seller_id = ?', q.sellerId);
    if (q.q) { params.push(`%${q.q}%`); where.push(`(s.awb ILIKE $${params.length} OR o.order_number ILIKE $${params.length} OR sl.legal_name ILIKE $${params.length})`); }
    const from = `FROM weight_disputes wd JOIN shipments s ON s.id = wd.shipment_id JOIN orders o ON o.id = s.order_id JOIN sellers sl ON sl.id = wd.seller_id JOIN courier_providers cp ON cp.id = wd.raised_by_provider ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    const total = Number((await db.query<{ n: string }>(`SELECT count(*) AS n ${from}`, params)).rows[0].n);
    const rows = await db.query(
      `SELECT wd.id, wd.status, wd.declared_weight_g, wd.billed_weight_g, wd.difference_g, wd.original_charge_paise, wd.disputed_charge_paise, wd.additional_charge_paise, wd.held_amount_paise,
              wd.seller_notes, wd.courier_notes, wd.raised_at, wd.dispute_deadline, wd.resolved_at, wd.aggregator, wd.external_ref, wd.courier_status, wd.courier_extra_paise, wd.charge_basis, wd.admin_alerted_at, s.awb, o.order_number, sl.id AS seller_id, sl.legal_name AS seller_name, cp.name AS courier_name
       ${from} ORDER BY (wd.status IN ('open','disputed')) DESC, wd.dispute_deadline ASC, wd.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`, params);
    const counts = await db.query(`SELECT status::text, count(*)::int AS n, COALESCE(sum(additional_charge_paise),0)::bigint AS amount FROM weight_disputes GROUP BY status`);
    return { items: rows.rows, total, page: q.page, pageSize: q.pageSize, pages: Math.max(1, Math.ceil(total / q.pageSize)), counts: Object.fromEntries(counts.rows.map((r) => [r.status, { n: r.n, amountPaise: Number(r.amount) }])) };
  });

  app.post('/v1/admin/weight-disputes/:disputeId/resolve', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request, reply) => {
    const id = z.string().uuid().parse((request.params as { disputeId: string }).disputeId);
    const input = z.object({ outcome: z.enum(['won', 'lost']), note: z.string().trim().max(1000).optional() }).parse(request.body);
    const admin = request.adminPrincipal!;
    const result = await withTransaction(async (client) => {
      const current = (await client.query<{ status: string; seller_id: string; additional_charge_paise: number }>('SELECT status, seller_id, additional_charge_paise FROM weight_disputes WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!current) return { error: 'DISPUTE_NOT_FOUND', status: 404 as number };
      if (current.status !== 'disputed') return { error: `Only disputed cases can be resolved (this one is ${current.status})`, status: 409 as number };
      const updated = (await client.query(`UPDATE weight_disputes SET status = $1::dispute_status_enum, courier_notes = COALESCE($2, courier_notes), resolved_at = now(), updated_at = now() WHERE id = $3 RETURNING id, status, resolved_at`, [input.outcome, input.note ?? null, id])).rows[0];
      await client.query(`INSERT INTO weight_dispute_history (dispute_id, from_status, to_status, changed_by, notes) VALUES ($1, 'disputed', $2::dispute_status_enum, $3, $4)`, [id, input.outcome, admin.userId, input.note ?? null]);
      if (input.outcome === 'lost' && current.additional_charge_paise > 0) await debitOnce(client, current.seller_id, id, current.additional_charge_paise, 'Weight dispute lost: extra freight charge');
      await audit(client, { sellerId: current.seller_id, actorUserId: admin.userId, action: `weight_dispute.admin_${input.outcome}`, targetType: 'weight_dispute', targetId: id, requestId: request.id, metadata: { outcome: input.outcome, amountPaise: input.outcome === 'lost' ? current.additional_charge_paise : 0 } });
      return { row: updated, sellerId: current.seller_id };
    });
    if (!('row' in result)) return reply.code(result.status).send({ error: result.error });
    await notify(result.sellerId, { kind: 'weight', title: input.outcome === 'won' ? 'Weight dispute won' : 'Weight dispute lost', body: input.outcome === 'won' ? 'The courier accepted your dispute. No extra charge was made.' : 'The courier upheld its weight. The extra charge was debited from your wallet.', screen: 'weight', entityId: id, dedupeKey: `weight-dispute:${id}` });
    return result.row;
  });

  // Pull the couriers' weight disputes now (the worker also does it every WEIGHT_DISPUTE_SYNC_MINUTES).
  app.post('/v1/admin/weight-disputes/sync', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request) => {
    const r = await syncWeightDisputes({ error: (o, m) => request.log.error(o, m), info: (m) => request.log.info(m) });
    return { ...r, unmatched: r.unmatched.length, unmatchedAwbs: r.unmatched.slice(0, 50), courierOnlyCount: r.courierOnly.count, courierOnlyPaise: r.courierOnly.paise };
  });

  // The courier's weight report, uploaded by the admin (for couriers without a disputes API, e.g. Shadowfax and Shiprocket): one row per AWB with the
  // weight the courier charged. Each row goes through the same rules as a synced dispute (seller's rate card, notification, one row per shipment).
  app.post('/v1/admin/weight-disputes/import', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request) => {
    const input = z.object({ rows: z.array(z.object({
      awb: z.string().trim().min(4).max(64), chargedWeightG: z.number().int().min(1).max(1_000_000), courierExtraPaise: z.number().int().min(0).max(100_000_000).default(0), note: z.string().trim().max(300).optional(),
    })).min(1).max(2000) }).parse(request.body);
    const r = { created: 0, unchanged: 0, skipped: 0, unmatched: [] as string[], failed: 0 };
    for (const row of input.rows) {
      const aggregator = (await db.query<{ aggregator: string | null }>('SELECT cp.aggregator FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id WHERE s.awb = $1 LIMIT 1', [row.awb])).rows[0]?.aggregator;
      if (!aggregator) { r.unmatched.push(row.awb); continue; }
      try {
        const o = await applyCourierDispute(aggregator, { externalId: `upload:${row.awb}`, awb: row.awb, state: 'pending', courierStatus: 'Courier weight report', declaredWeightG: 0, chargedWeightG: row.chargedWeightG,
          courierExtraForwardPaise: row.courierExtraPaise, courierExtraRtoPaise: 0, raisedAt: null, deadlineAt: null, courierNote: row.note ?? null });
        if (o.kind === 'unmatched') r.unmatched.push(row.awb); else if (o.kind === 'created') r.created += 1; else if (o.kind === 'skipped') r.skipped += 1; else r.unchanged += 1;
        if (o.note) { const { sellerId, ...note } = o.note; await notify(sellerId, note); }
      } catch (e) { r.failed += 1; request.log.error(e, `Weight report row for AWB ${row.awb} could not be applied`); }
    }
    await withTransaction((c) => audit(c, { actorUserId: request.adminPrincipal!.userId, action: 'admin.weight_report_imported', targetType: 'weight_dispute', targetId: 'import', requestId: request.id, metadata: { rows: input.rows.length, created: r.created } })).catch(() => {});
    return { ...r, unmatched: r.unmatched.length, unmatchedAwbs: r.unmatched.slice(0, 50) };
  });

  app.get('/v1/admin/tds', { preHandler: requirePlatformAdmin }, async (request) => pageWithTotal((t, v) => db.query(t, v), 'SELECT t.*, s.legal_name AS seller_name FROM tds_entries t JOIN sellers s ON s.id = t.seller_id ORDER BY t.created_at DESC, t.id', [], pageOf(request.query)));
}
