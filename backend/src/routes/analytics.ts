import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { db, withSellerTransaction } from '../db/client.js';
import { requireSeller } from './seller.js';
import { requirePlatformAdmin } from '../lib/adminAuth.js';
import { aggregatorBalances } from '../lib/aggregatorBalance.js';
import { workerHealth } from '../lib/workerHealth.js';
import { normalizeState } from '../lib/indiaStates.js';
import { IST, cached, codPending, invalidateMetrics, pct, pickupMissedSql, pickupPendingSql, windowSql } from '../lib/metrics.js';

function seller(request: FastifyRequest) { if (!request.principal) throw Object.assign(new Error('Authentication required'), { statusCode: 401 }); return request.principal.sellerId; }

// Definitions (one place for every dashboard): see lib/metrics.ts. Windows are India dates; cancelled shipments are never in a rate;
// delivery / RTO rates are shares of FINISHED parcels (delivered + returned + lost); in transit, pickup pending and open NDR are live snapshots.
const range = z.object({ days: z.coerce.number().int().min(1).max(365).default(30), from: z.string().date().optional(), to: z.string().date().optional() })
  .refine((v) => !v.from === !v.to, { message: 'Send both from and to, or neither' })
  .refine((v) => !v.from || !v.to || (v.from <= v.to && (Date.parse(v.to) - Date.parse(v.from)) / 864e5 <= 365), { message: 'Pick a from and to date up to 366 days apart, with from on or before to' });
type Range = z.infer<typeof range>;
const rangeKey = (q: Range) => (q.from && q.to ? `${q.from}_${q.to}` : `d${q.days}`);

const summarize = async (client: Pool | PoolClient, q: Range, sellerId?: string) => {
  const explicit = q.from && q.to ? { from: q.from, to: q.to } : null;
  // $1 = seller (when scoped); the window is expressed as parameters so every query shares them.
  const args: unknown[] = sellerId ? [sellerId] : [];
  const sc = sellerId ? 'AND seller_id = $1' : '';
  const al = (a: string) => (sellerId ? `AND ${a}.seller_id = $1` : '');
  args.push(explicit ? explicit.from : null, explicit ? explicit.to : null, q.days);
  const f = args.length - 2, t = args.length - 1, d = args.length;
  const win = (col: string) => windowSql(col, f, t, d);
  const live = sellerId ? [sellerId] : [];
  const [ndrReasons, ship, now, orders, awaiting, today, trend, states, couriers, payments, rtoCost] = await Promise.all([
    // Why parcels hit an NDR: cases opened in the window (same window as every other card).
    client.query<{ reason: string; n: number }>(`SELECT ndr_reason::text AS reason, count(*)::int AS n FROM ndr_cases WHERE ${windowSql('opened_at', f, t, d)} ${sc} GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, args),
    // One pass over the window's shipments.
    client.query<{ shipped: number; delivered: number; rto: number; lost: number; ndr_hit: number; first_attempt: number; spend: string; gst: string; rto_forward: string; avg_days: string | null }>(
      `SELECT count(*) FILTER (WHERE sh.state <> 'cancelled')::int AS shipped,
              count(*) FILTER (WHERE sh.state = 'delivered')::int AS delivered,
              count(*) FILTER (WHERE sh.state IN ('rto','rto_in_transit'))::int AS rto,
              count(*) FILTER (WHERE sh.state = 'lost')::int AS lost,
              count(*) FILTER (WHERE sh.state <> 'cancelled' AND EXISTS (SELECT 1 FROM ndr_cases n WHERE n.shipment_id = sh.id))::int AS ndr_hit, count(*) FILTER (WHERE sh.state = 'delivered' AND NOT EXISTS (SELECT 1 FROM ndr_cases n WHERE n.shipment_id = sh.id))::int AS first_attempt,
              COALESCE(sum(sh.shipping_charge_paise) FILTER (WHERE sh.state <> 'cancelled'),0)::bigint AS spend,
              (SELECT COALESCE(sum(w.gst_paise),0)::bigint FROM wallet_entries w JOIN shipments sh ON w.reference_type = 'shipment' AND w.reference_id = sh.id::text
                WHERE w.gst_paise IS NOT NULL AND sh.state <> 'cancelled' AND ${win('sh.created_at')} ${al('sh')}) AS gst,
              COALESCE(sum(sh.shipping_charge_paise) FILTER (WHERE sh.state IN ('rto','rto_in_transit')),0)::bigint AS rto_forward,
              avg(EXTRACT(EPOCH FROM (sh.delivered_at - sh.booked_at)) / 86400) FILTER (WHERE sh.state = 'delivered' AND sh.delivered_at IS NOT NULL AND sh.booked_at IS NOT NULL) AS avg_days
       FROM shipments sh WHERE ${win('sh.created_at')} ${al('sh')}`, args),
    // Right now, whatever the window.
    client.query<{ in_transit: number; ofd: number; ndr: number; pickup_pending: number; pickup_missed: number }>(
      `SELECT count(*) FILTER (WHERE state = 'in_transit')::int AS in_transit, count(*) FILTER (WHERE state = 'out_for_delivery')::int AS ofd,
              count(*) FILTER (WHERE state = 'ndr')::int AS ndr, count(*) FILTER (WHERE ${pickupPendingSql()})::int AS pickup_pending, count(*) FILTER (WHERE ${pickupMissedSql()})::int AS pickup_missed
       FROM shipments WHERE state IN ('booked','pickup_pending','pickup_scheduled','in_transit','out_for_delivery','ndr') ${sc}`, live),
    client.query<{ placed: number; cancelled: number; unbooked: number }>(
      `SELECT count(*) FILTER (WHERE state NOT IN ('draft','cancelled'))::int AS placed, count(*) FILTER (WHERE state = 'cancelled')::int AS cancelled, (SELECT count(*)::int FROM orders o WHERE ${win('o.created_at')} AND o.state NOT IN ('draft','cancelled') ${al('o')} AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id AND s.state <> 'cancelled')) AS unbooked
       FROM orders WHERE ${win('created_at')} ${sc}`, args),
    // Orders still waiting for a courier (live): they are the "Ready to ship" tab in Track.
    client.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders o WHERE o.state IN ('new','ready_to_ship') AND o.order_flow <> 'reverse' AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id AND NOT s.order_released) ${al('o')}`, live),
    client.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE created_at >= ((now() ${IST})::date::timestamp ${IST}) AND state NOT IN ('draft','cancelled') ${sc}`, live),
    // Orders per day (by order date) and deliveries per day (by delivery date), one grouped pass each.
    client.query<{ day: string; orders: number; delivered: number }>(
      `WITH days AS (SELECT generate_series(COALESCE($${f}::date, (now() ${IST})::date - ($${d}::int - 1)), COALESCE($${t}::date, (now() ${IST})::date), interval '1 day')::date AS day),
            o AS (SELECT (created_at ${IST})::date AS day, count(*)::int AS n FROM orders WHERE ${win('created_at')} AND state NOT IN ('draft','cancelled') ${sc} GROUP BY 1),
            dl AS (SELECT (delivered_at ${IST})::date AS day, count(*)::int AS n FROM shipments WHERE state = 'delivered' AND ${win('delivered_at')} ${sc} GROUP BY 1)
       SELECT to_char(days.day,'DD Mon') AS day, COALESCE(o.n,0) AS orders, COALESCE(dl.n,0) AS delivered
       FROM days LEFT JOIN o ON o.day = days.day LEFT JOIN dl ON dl.day = days.day ORDER BY days.day`, args),
    // State, product, channel and day wise shipments: the same parcels as zone wise, grouped four other ways, for the seller only
    // (groupedShipments at the end of this file). Cancelled parcels are left out.
    // The parcels are counted in the database; names are tidied up afterwards.
    // One parcel with two products is counted under both products.
    sellerId ? groupedShipments(client, win('sh.created_at'), al('sh'), args) : {},
    client.query<{ name: string; total: number; delivered: number; finished: number }>(
      `SELECT cp.name, count(*)::int AS total, count(*) FILTER (WHERE sh.state = 'delivered')::int AS delivered,
              count(*) FILTER (WHERE sh.state IN ('delivered','rto','rto_in_transit','lost'))::int AS finished
       FROM shipments sh JOIN courier_providers cp ON cp.id = sh.provider_id
       WHERE ${win('sh.created_at')} AND sh.state <> 'cancelled' AND cp.name NOT ILIKE 'ecom%express%' ${al('sh')} GROUP BY cp.name ORDER BY total DESC LIMIT 6`, args),
    // COD vs prepaid: orders (not cancelled) created in the window, with the COD amount to collect and the prepaid order value.
    client.query<{ mode: string; orders: number; value: string }>(
      `SELECT payment_mode::text AS mode, count(*)::int AS orders, COALESCE(sum(CASE WHEN payment_mode = 'cod' THEN cod_amount_paise ELSE total_paise END),0)::bigint AS value
       FROM orders WHERE ${win('created_at')} AND state NOT IN ('draft','cancelled') ${sc} GROUP BY payment_mode`, args),
    // Freight charged for the return journey (one wallet debit per returned parcel).
    client.query<{ v: string }>(`SELECT COALESCE(sum(amount_paise),0)::bigint AS v FROM wallet_entries WHERE reference_type = 'shipment_rto' AND entry_type = 'debit' AND ${win('created_at')} ${sc}`, args),
    // OLD: pickup compliance (picked up within 24 hours, of the parcels whose 24 hours are over). Now read by the pickup speed query below, which looks at the same parcels.
    // client.query<{ on_time: number; due: number }>(
    //   `SELECT count(*) FILTER (WHERE fs.first_scan IS NOT NULL AND fs.first_scan <= sh.booked_at + interval '24 hours')::int AS on_time,
    //   count(*) FILTER (WHERE fs.first_scan IS NOT NULL OR sh.booked_at < now() - interval '24 hours')::int AS due
    //   FROM shipments sh
    //   LEFT JOIN LATERAL (SELECT min(e.occurred_at) AS first_scan FROM shipment_events e WHERE e.shipment_id = sh.id AND e.state IN ('in_transit','out_for_delivery','delivered','ndr','rto','rto_in_transit')) fs ON true
    //   WHERE ${win('sh.booked_at')} AND sh.state <> 'cancelled' AND sh.courier_cancelled_at IS NULL ${al('sh')}`, args),
  ]);
  const s = ship.rows[0]; const n = now.rows[0]; const o = orders.rows[0];
  // Extra views of the same window: the previous period of equal length, pickup speed, delivery quality and promised-date adherence per zone.
  const istDay = (offsetMs = 0) => new Date(Date.now() + 19_800_000 + offsetMs).toISOString().slice(0, 10);
  const shift = (iso: string, days: number) => new Date(Date.parse(iso) + days * 864e5).toISOString().slice(0, 10);
  const curTo = explicit ? explicit.to : istDay();
  const curFrom = explicit ? explicit.from : shift(curTo, -(q.days - 1));
  const span = Math.round((Date.parse(curTo) - Date.parse(curFrom)) / 864e5) + 1;
  const prevTo = shift(curFrom, -1); const prevFrom = shift(prevTo, -(span - 1));
  const pargs: unknown[] = sellerId ? [sellerId, prevFrom, prevTo, 1] : [prevFrom, prevTo, 1];
  const pf = pargs.length - 2, pt = pargs.length - 1, pd = pargs.length;
  const pwin = (col: string) => windowSql(col, pf, pt, pd);
  const firstScan = "LEFT JOIN LATERAL (SELECT min(e.occurred_at) AS first_scan FROM shipment_events e WHERE e.shipment_id = sh.id AND e.state IN ('in_transit','out_for_delivery','delivered','ndr','rto','rto_in_transit')) fs ON true";
  // Delivered by the promised date is counted in groupSql, at the end of this file.
  const [prev, prevOrders, buckets, zones, zoneCouriers] = await Promise.all([
    client.query<{ shipped: number; delivered: number; rto: number; lost: number }>(
      `SELECT count(*) FILTER (WHERE sh.state <> 'cancelled')::int AS shipped, count(*) FILTER (WHERE sh.state = 'delivered')::int AS delivered,
              count(*) FILTER (WHERE sh.state IN ('rto','rto_in_transit'))::int AS rto, count(*) FILTER (WHERE sh.state = 'lost')::int AS lost
       FROM shipments sh WHERE ${pwin('sh.created_at')} ${al('sh')}`, pargs),
    client.query<{ placed: number }>(`SELECT count(*) FILTER (WHERE state NOT IN ('draft','cancelled'))::int AS placed FROM orders sh WHERE ${pwin('created_at')} ${sc}`, pargs),
    client.query<{ booked: number; h24: number; h48: number; hmore: number; due: number }>(
      `SELECT count(*)::int AS booked, count(*) FILTER (WHERE fs.first_scan IS NOT NULL OR sh.booked_at < now() - interval '24 hours')::int AS due,
              count(*) FILTER (WHERE fs.first_scan <= sh.booked_at + interval '24 hours')::int AS h24,
              count(*) FILTER (WHERE fs.first_scan > sh.booked_at + interval '24 hours' AND fs.first_scan <= sh.booked_at + interval '48 hours')::int AS h48,
              count(*) FILTER (WHERE fs.first_scan > sh.booked_at + interval '48 hours')::int AS hmore
       FROM shipments sh ${firstScan}
       WHERE ${win('sh.booked_at')} AND sh.state <> 'cancelled' AND sh.courier_cancelled_at IS NULL ${al('sh')}`, args),
    // client.query<{ delivered: number; first_attempt: number; with_edd: number; in_edd: number }>(
    //   `SELECT count(*) FILTER (WHERE sh.state = 'delivered')::int AS delivered,
    //   count(*) FILTER (WHERE sh.state = 'delivered' AND NOT EXISTS (SELECT 1 FROM ndr_cases n WHERE n.shipment_id = sh.id))::int AS first_attempt,
    //   count(*) FILTER (WHERE sh.state = 'delivered' AND sh.promised_delivery_at IS NOT NULL AND sh.delivered_at IS NOT NULL)::int AS with_edd,
    //   count(*) FILTER (WHERE sh.state = 'delivered' AND sh.promised_delivery_at IS NOT NULL AND sh.delivered_at IS NOT NULL AND ${inTime})::int AS in_edd
    //   FROM shipments sh WHERE ${win('sh.created_at')} ${al('sh')}`, args),
    // The parcels per zone, and per zone and courier, for the "Shipments by" box.
    client.query<ZoneCounts>(groupSql("sh.quote_snapshot->>'zone' AS zone, NULL AS name", '', win('sh.created_at'), al('sh')), args),
    // Only the seller's dashboard shows couriers, states, products, channels and days; the admin dashboard does not, so it skips that work.
    sellerId ? client.query<ZoneCourier>(groupSql("sh.quote_snapshot->>'zone' AS zone, cp.name", 'JOIN courier_providers cp ON cp.id = sh.provider_id',
      `${win('sh.created_at')} AND cp.name NOT ILIKE 'ecom%express%'`, al('sh'), '1, 2'), args) : { rows: [] },
  ]);
  const pv = prev.rows[0]; const pFinished = pv.delivered + pv.rto + pv.lost;
  const bk = buckets.rows[0]; const zoneSum = (k: 'with_edd' | 'in_edd') => zones.rows.reduce((a, z) => a + z[k], 0);
  const ZONE_ORDER: [string, string][] = [['within_city', 'Zone A'], ['within_state', 'Zone B'], ['metro_to_metro', 'Zone C'], ['rest_of_india', 'Zone D'], ['ne_jk', 'Zone E']];
  const finished = s.delivered + s.rto + s.lost; const spend = Number(s.spend) + Number(s.gst);
  const payMix = (mode: string) => { const r = payments.rows.find((x) => x.mode === mode); return { orders: r ? Number(r.orders) : 0, valuePaise: r ? Number(r.value) : 0 }; };
  return {
    window: explicit ?? { days: q.days },
    metrics: {
      orderVolume: o.placed, todayVolume: today.rows[0].n,
      shipped: s.shipped, ordersToShip: s.shipped + o.unbooked /* booked + orders of the window still without a courier */, finished, ndrParcels: s.ndr_hit,
      inTransit: n.in_transit + n.ofd, // right now
      deliveryRate: pct(s.delivered, finished), rtoRate: pct(s.rto, finished), ndrRate: pct(s.ndr_hit, s.shipped),
      avgDeliveryDays: s.avg_days === null ? null : Math.round(Number(s.avg_days) * 10) / 10,
      pickupCompliance: pct(bk.h24, bk.due),
      shippingSpendPaise: spend, avgShippingPaise: s.shipped ? Math.round(spend / s.shipped) : null, // freight + the GST the wallet really paid (none before migration 0091)
      orderCancelled: o.cancelled,
    },
    rto: { count: s.rto, ratePct: pct(s.rto, finished), forwardFreightPaise: Number(s.rto_forward), returnFreightPaise: Number(rtoCost.rows[0].v) },
    // Cards: Ready to ship, Pickup pending, In transit, Out for delivery, NDR are live; Delivered, RTO, Lost, Cancelled cover the window.
    pipeline: { ready_to_ship: awaiting.rows[0].n, pickup_pending: n.pickup_pending, in_transit: n.in_transit, out_for_delivery: n.ofd, ndr: n.ndr, delivered: s.delivered, rto: s.rto, lost: s.lost, cancelled: o.cancelled },
    trend: trend.rows.map((x) => ({ ...x, orders: Number(x.orders), delivered: Number(x.delivered) })),
    ...states,
    courierMix: couriers.rows.map((x) => ({ name: x.name, total: Number(x.total), delivered: Number(x.delivered), finished: Number(x.finished) })),
    paymentMix: { cod: payMix('cod'), prepaid: payMix('prepaid') },
    // The period right before this one, same length: what the cards are compared against.
    previous: { from: prevFrom, to: prevTo, orderVolume: prevOrders.rows[0].placed, shipped: pv.shipped, delivered: pv.delivered, rto: pv.rto, deliveryRate: pct(pv.delivered, pFinished), rtoRate: pct(pv.rto, pFinished) },
    // Booked parcels (not cancelled) by how long the first courier scan took. Parcels with no scan yet are in none of the three.
    pickupSpeed: { booked: bk.booked, within24h: bk.h24, between24and48h: bk.h48, beyond48h: bk.hmore, within24hPct: pct(bk.h24, bk.booked), between24and48hPct: pct(bk.h48, bk.booked), beyond48hPct: pct(bk.hmore, bk.booked) },
    // Delivered parcels: delivered without any NDR, and delivered on or before the promised date (booking date + 5 days until couriers send their own date).
    deliveryQuality: { delivered: s.delivered, firstAttemptPct: pct(s.first_attempt, s.delivered), withinPromisedDatePct: pct(zoneSum('in_edd'), zoneSum('with_edd')) },
    zoneSla: ZONE_ORDER.map(([code, label]) => { const z = zones.rows.find((r) => r.zone === code); return { zone: label, delivered: z?.with_edd ?? 0, withinPromisedDatePct: z ? pct(z.in_edd, z.with_edd) : null }; }), zoneShipments: zoneShipments(zones.rows, zoneCouriers.rows, ZONE_ORDER), courierShipments: withBest(byName(zoneCouriers.rows)),
    ndrReasons: (() => { const total = ndrReasons.rows.reduce((a, r) => a + r.n, 0); return ndrReasons.rows.map((r) => ({ reason: r.reason, count: r.n, pct: pct(r.n, total) })); })(),
  };
};

// "Decisions waiting on you": live NDR, weight-dispute, missed-pickup and COD figures for the seller (open items, not date-filtered).
async function sellerQueue(client: PoolClient, sellerId: string) {
  const [ndr, ndrReasons, wd, wdCouriers, pickup, pickupCouriers, codToday, cod, ndrAnswered] = await Promise.all([
    client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ndr_cases WHERE seller_id = $1 AND state = 'open'`, [sellerId]),
    client.query<{ reason: string; n: number }>(`SELECT ndr_reason::text AS reason, count(*)::int AS n FROM ndr_cases WHERE seller_id = $1 AND state = 'open' GROUP BY 1 ORDER BY 2 DESC LIMIT 4`, [sellerId]),
    client.query<{ n: number; held: string }>(`SELECT count(*)::int AS n, COALESCE(sum(held_amount_paise),0)::bigint AS held FROM weight_disputes WHERE seller_id = $1 AND status = 'open'`, [sellerId]),
    client.query<{ name: string; n: number; amount: string }>(`SELECT cp.name, count(*)::int AS n, COALESCE(sum(wd.additional_charge_paise),0)::bigint AS amount FROM weight_disputes wd JOIN courier_providers cp ON cp.id = wd.raised_by_provider WHERE wd.seller_id = $1 AND wd.status = 'open' GROUP BY cp.name ORDER BY n DESC LIMIT 4`, [sellerId]),
    client.query<{ pending: number; missed: number; oldest_hours: number | null }>(
      `SELECT count(*) FILTER (WHERE ${pickupPendingSql()})::int AS pending, count(*) FILTER (WHERE ${pickupMissedSql()})::int AS missed,
              (EXTRACT(EPOCH FROM now() - min(booked_at) FILTER (WHERE ${pickupPendingSql()})) / 3600)::int AS oldest_hours
       FROM shipments WHERE seller_id = $1 AND state IN ('booked','pickup_pending','pickup_scheduled')`, [sellerId]),
    client.query<{ name: string; n: number }>(`SELECT cp.name, count(*)::int AS n FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id WHERE s.seller_id = $1 AND ${pickupMissedSql('s.')} GROUP BY cp.name ORDER BY n DESC LIMIT 4`, [sellerId]),
    client.query<{ v: string }>(`SELECT COALESCE(sum(o.cod_amount_paise),0)::bigint AS v FROM shipments s JOIN orders o ON o.id = s.order_id WHERE s.seller_id = $1 AND s.state = 'delivered' AND o.payment_mode = 'cod' AND s.delivered_at >= ((now() ${IST})::date::timestamp ${IST})`, [sellerId]),
    codPending(client, sellerId),
    // Parcels still in NDR whose case the seller already answered: they wait for the courier, not for the seller.
    client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ndr_cases c JOIN shipments s ON s.id = c.shipment_id WHERE c.seller_id = $1 AND c.state IN ('reattempt_requested','rto_requested') AND s.state = 'ndr'`, [sellerId]),
  ]);
  return {
    ndr: { open: ndr.rows[0].n, answered: ndrAnswered.rows[0].n, reasons: ndrReasons.rows },
    weight: { open: wd.rows[0].n, heldPaise: Number(wd.rows[0].held), couriers: wdCouriers.rows.map((r) => ({ name: r.name, count: r.n, amountPaise: Number(r.amount) })) },
    pickup: { pending: pickup.rows[0].pending, missed: pickup.rows[0].missed, oldestHours: pickup.rows[0].oldest_hours, couriers: pickupCouriers.rows },
    // COD: delivered today, the next payout, and everything still owed to the seller (cycles not paid + delivered COD not yet in a cycle, both after freight).
    cod: { deliveredTodayPaise: Number(codToday.rows[0].v), nextExpectedPaise: cod.nextExpectedPaise, nextExpectedDate: cod.nextExpectedDate, pendingPaise: cod.totalPaise },
  };
}

export async function analyticsRoutes(app: FastifyInstance) {
  // Figures are shared for a few seconds between tabs; a booking, cancel or tracking update by this seller clears them (invalidateMetrics).
  app.get('/v1/analytics/dashboard', { preHandler: requireSeller }, async (request) => {
    const q = range.parse(request.query);
    const id = seller(request);
    return cached(`seller:${id}:dash:${rangeKey(q)}`, 10_000, () => withSellerTransaction(id, async (client) => ({ ...(await summarize(client, q, id)), queue: await sellerQueue(client, id) })));
  });
  // Pickup reschedule: every missed pickup gets a fresh pickup window tomorrow. The courier is not contacted from here.
  app.post('/v1/analytics/dashboard/reschedule-pickups', { preHandler: requireSeller }, async (request) => {
    const id = seller(request);
    const out = await withSellerTransaction(id, async (client) => {
      const r = await client.query(`UPDATE shipments SET pickup_scheduled_at = (((now() ${IST})::date + 1 + time '14:00') ${IST}), pickup_deadline_at = (((now() ${IST})::date + 1 + time '18:00') ${IST}), updated_at = now()
        WHERE seller_id = $1 AND ${pickupMissedSql()} RETURNING id`, [id]);
      return { rescheduled: r.rowCount ?? 0, message: r.rowCount ? `${r.rowCount} pickup${r.rowCount === 1 ? '' : 's'} marked for re-pickup tomorrow` : 'No missed pickups to reschedule' };
    });
    invalidateMetrics(id);
    return out;
  });
  app.get('/v1/admin/analytics/dashboard', { preHandler: requirePlatformAdmin }, async (request, reply) => {
    const q = range.parse(request.query);
    // A custom range needs both dates, in order, at most a year apart (it drives a per-day series).
    if (!q.from !== !q.to || (q.from && q.to && (q.from > q.to || (Date.parse(q.to) - Date.parse(q.from)) / 864e5 > 365))) return reply.code(400).send({ error: 'INVALID_DATE_RANGE', message: 'Pick a from and to date up to 366 days apart.' });
    return cached(`admin:dash:${rangeKey(q)}`, 30_000, async () => {
      const data = await summarize(db, q);
      const explicit = q.from && q.to;
      const f = 1, t = 2, d = 3;
      const [tracking, sellers, ndr, kyc, cod, daily, pickups, pickupTotal, signups] = await Promise.all([
        // Tracking arrives by the aggregator's webhook (or the poll): say so loudly when it is not arriving.
        db.query<{ last_at: string | null; last24: number; stuck: number; live: number; courier_cancelled: number }>(
          `SELECT (SELECT max(received_at) FROM webhook_deliveries WHERE provider_code IN (SELECT code FROM courier_aggregators)) AS last_at,
                  (SELECT count(*)::int FROM webhook_deliveries WHERE provider_code IN (SELECT code FROM courier_aggregators) AND received_at > now() - interval '24 hours') AS last24,
                  (SELECT count(*)::int FROM shipments sh JOIN courier_providers cp ON cp.id = sh.provider_id WHERE cp.aggregator IS NOT NULL AND sh.state = 'booked' AND sh.courier_cancelled_at IS NULL AND sh.booked_at < now() - interval '48 hours') AS stuck,
                  (SELECT count(*)::int FROM shipments sh JOIN courier_providers cp ON cp.id = sh.provider_id WHERE cp.aggregator IS NOT NULL AND sh.state NOT IN ('cancelled','delivered')) AS live,
                  (SELECT count(*)::int FROM shipments WHERE courier_cancelled_at IS NOT NULL AND state IN ('booked','pickup_pending','pickup_scheduled')) AS courier_cancelled`),
        db.query<{ value: number }>(`SELECT count(*)::int AS value FROM sellers WHERE state='active'`),
        db.query<{ value: number }>(`SELECT count(*)::int AS value FROM ndr_cases WHERE state = 'open'`),
        db.query<{ value: number }>(`SELECT count(*)::int AS value FROM seller_kyc WHERE status = 'pending_review'`),
        codPending(db),
        // Packets (non-cancelled shipments) per day split by payment mode, for the same window as the stat cards.
        db.query<{ day: string; prepaid: number; cod: number }>(
          `WITH days AS (SELECT generate_series(COALESCE($${f}::date, (now() ${IST})::date - ($${d}::int - 1)), COALESCE($${t}::date, (now() ${IST})::date), interval '1 day')::date AS day),
                p AS (SELECT (sh.created_at ${IST})::date AS day, count(*) FILTER (WHERE o.payment_mode = 'prepaid')::int AS prepaid, count(*) FILTER (WHERE o.payment_mode = 'cod')::int AS cod
                      FROM shipments sh JOIN orders o ON o.id = sh.order_id WHERE ${windowSql('sh.created_at', f, t, d)} AND sh.state <> 'cancelled' GROUP BY 1)
           SELECT to_char(days.day,'DD Mon') AS day, COALESCE(p.prepaid,0) AS prepaid, COALESCE(p.cod,0) AS cod FROM days LEFT JOIN p ON p.day = days.day ORDER BY days.day`, [explicit ? q.from : null, explicit ? q.to : null, q.days]),
        // Pickups pending right now (not date-filtered), grouped by seller.
        db.query<{ id: string; legal_name: string; nexgo_code: string; n: number; overdue: number; oldest_hours: number | null }>(
          `SELECT s.id, s.legal_name, s.nexgo_code, count(*)::int AS n, count(*) FILTER (WHERE ${pickupMissedSql('sh.')})::int AS overdue,
                  (EXTRACT(EPOCH FROM now() - min(sh.booked_at)) / 3600)::int AS oldest_hours
           FROM shipments sh JOIN sellers s ON s.id = sh.seller_id
           WHERE ${pickupPendingSql('sh.')} GROUP BY s.id, s.legal_name, s.nexgo_code ORDER BY n DESC, s.legal_name LIMIT 10`),
        db.query<{ total: number; missed: number }>(`SELECT count(*)::int AS total, count(*) FILTER (WHERE ${pickupMissedSql()})::int AS missed FROM shipments WHERE ${pickupPendingSql()}`),
        db.query(`SELECT s.id, s.legal_name, s.nexgo_code, s.created_at, COALESCE(k.status, 'unsubmitted') AS kyc_status, poc.email
           FROM sellers s LEFT JOIN seller_kyc k ON k.seller_id = s.id
           LEFT JOIN LATERAL (SELECT u.email FROM seller_memberships m JOIN users u ON u.id = m.user_id WHERE m.seller_id = s.id ORDER BY (m.role = 'owner') DESC, m.created_at LIMIT 1) poc ON true
           ORDER BY s.created_at DESC LIMIT 6`),
      ]);
      // Courier assignment queue: how many bookings wait, run, and how long a recent booking took (95th percentile).
      const queue = await db.query<{ queued: number; running: number; p95: number | null; oldest: number | null }>(
        `SELECT count(*) FILTER (WHERE state = 'queued')::int AS queued, count(*) FILTER (WHERE state = 'running')::int AS running,
                (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::int FROM (SELECT duration_ms FROM assign_batch_items WHERE state IN ('ok','failed') AND duration_ms IS NOT NULL ORDER BY finished_at DESC LIMIT 200) r) AS p95,
                (EXTRACT(EPOCH FROM now() - min(b.created_at) FILTER (WHERE i.state = 'queued')))::int AS oldest
         FROM assign_batch_items i JOIN assign_batches b ON b.id = i.batch_id WHERE i.state IN ('queued','running')`);
      // Weight disputes waiting for a decision (all sellers), with the extra freight claimed.
      const wd = (await db.query<{ n: number; amount: string }>(`SELECT count(*)::int AS n, COALESCE(sum(additional_charge_paise),0)::bigint AS amount FROM weight_disputes WHERE status IN ('open','disputed')`)).rows[0];
      return {
        ...data, weightDisputes: { open: wd?.n ?? 0, amountPaise: Number(wd?.amount ?? 0) },
        activeSellers: sellers.rows[0].value, ndrOpen: ndr.rows[0].value, kycPending: kyc.rows[0].value, codPendingPaise: cod.totalPaise,
        daily: daily.rows.map((r) => ({ day: r.day, prepaid: r.prepaid, cod: r.cod })),
        pickupPending: { total: pickupTotal.rows[0].total, missed: pickupTotal.rows[0].missed, sellers: pickups.rows.map((r) => ({ id: r.id, name: r.legal_name, code: r.nexgo_code, count: r.n, overdue: r.overdue, oldestHours: r.oldest_hours })) },
        recentSignups: signups.rows,
        assignQueue: { queued: queue.rows[0]?.queued ?? 0, running: queue.rows[0]?.running ?? 0, p95Ms: queue.rows[0]?.p95 ?? null, oldestWaitSeconds: queue.rows[0]?.oldest ?? null },
        aggregatorBalances: await aggregatorBalances().catch(() => []),
        worker: await workerHealth(),
        trackingHealth: { lastWebhookAt: tracking.rows[0].last_at, webhooks24h: tracking.rows[0].last24, stuckBooked: tracking.rows[0].stuck, liveShipments: tracking.rows[0].live, courierCancelled: tracking.rows[0].courier_cancelled },
      };
    });
  });
}

type ZoneCounts = { zone: string | null; total: number; delivered: number; in_transit: number; ofd: number; ndr: number; rto: number; avg_days: string | null; with_edd: number; in_edd: number };
type GroupCounts = { name: string; total: number; delivered: number; in_transit: number; ofd: number; ndr: number; rto: number; finished: number; avg_days: string | null; days_n: number; with_edd: number; in_edd: number };
type ZoneCourier = GroupCounts & { zone: string | null };
// Booked parcels of the window, counted per group (zone and courier, or customer state). `group` must select the columns named or numbered in `by`.
const groupSql = (group: string, join: string, window: string, scope: string, by = '1') => `SELECT ${group}, count(*)::int AS total,
    count(*) FILTER (WHERE sh.state = 'delivered')::int AS delivered, count(*) FILTER (WHERE sh.state = 'in_transit')::int AS in_transit,
    count(*) FILTER (WHERE sh.state = 'out_for_delivery')::int AS ofd, count(*) FILTER (WHERE sh.state = 'ndr')::int AS ndr,
    count(*) FILTER (WHERE sh.state IN ('rto','rto_in_transit'))::int AS rto, count(*) FILTER (WHERE sh.state IN ('delivered','rto','rto_in_transit','lost'))::int AS finished,
    avg(EXTRACT(EPOCH FROM (sh.delivered_at - sh.booked_at)) / 86400) FILTER (WHERE sh.state = 'delivered' AND sh.delivered_at IS NOT NULL AND sh.booked_at IS NOT NULL) AS avg_days,
    count(*) FILTER (WHERE sh.state = 'delivered' AND sh.delivered_at IS NOT NULL AND sh.booked_at IS NOT NULL)::int AS days_n,
    count(*) FILTER (WHERE sh.state = 'delivered' AND sh.promised_delivery_at IS NOT NULL AND sh.delivered_at IS NOT NULL)::int AS with_edd,
    count(*) FILTER (WHERE sh.state = 'delivered' AND sh.promised_delivery_at IS NOT NULL AND (sh.delivered_at ${IST})::date <= (sh.promised_delivery_at ${IST})::date)::int AS in_edd
  FROM shipments sh ${join}
  WHERE ${window} AND sh.state <> 'cancelled' ${scope} GROUP BY ${by} ORDER BY total DESC, name`;
/** A courier needs this many finished parcels in a zone before it can be called the best one there. */
const BEST_COURIER_MIN = 5;
const oneDecimal = (v: string | null) => (v === null ? null : Math.round(Number(v) * 10) / 10);
const counts = (r: Omit<ZoneCounts, 'zone' | 'avg_days' | 'with_edd' | 'in_edd'>) => ({ total: r.total, delivered: r.delivered, inTransit: r.in_transit, ofd: r.ofd, ndr: r.ndr, rto: r.rto, other: r.total - r.delivered - r.in_transit - r.ofd - r.ndr - r.rto });
/** One row per zone A to E: where its parcels are now, days to deliver, on-time share, its couriers and the best of them (highest delivered / finished). `other` = waiting for pickup or lost, so a row always adds up. Parcels saved without a zone get their own row. */
function zoneShipments(rows: ZoneCounts[], couriers: ZoneCourier[], order: [string, string][]) {
  const empty = { total: 0, delivered: 0, in_transit: 0, ofd: 0, ndr: 0, rto: 0, avg_days: null, with_edd: 0, in_edd: 0 };
  const row = (code: string | null, label: string) => {
    const z = rows.find((r) => r.zone === code) ?? empty;
    const list = couriers.filter((c) => c.zone === code).map((c) => ({ name: c.name, ...counts(c), finished: c.finished, deliveryRate: pct(c.delivered, c.finished), avgDays: oneDecimal(c.avg_days) }));
    const best = list.filter((c) => c.finished >= BEST_COURIER_MIN && c.delivered > 0).sort((a, b) => b.delivered / b.finished - a.delivered / a.finished || b.delivered - a.delivered)[0];
    return { zone: label, ...counts(z), avgDays: oneDecimal(z.avg_days), onTimePct: pct(z.in_edd, z.with_edd), bestCourier: best ? { name: best.name, deliveryRate: best.deliveryRate } : null, couriers: list };
  };
  const none = row(null, 'No zone');
  return [...order.map(([code, label]) => row(code, label)), ...(none.total ? [none] : [])];
}
/** One row per name (courier or state) with its rows added together. Biggest first. */
function byName(rows: GroupCounts[]) {
  return [...new Set(rows.map((r) => r.name))].map((name) => {
    const own = rows.filter((r) => r.name === name);
    const sum = (k: 'total' | 'delivered' | 'in_transit' | 'ofd' | 'ndr' | 'rto' | 'finished' | 'days_n' | 'with_edd' | 'in_edd') => own.reduce((a, r) => a + r[k], 0);
    const n = sum('days_n'); const days = own.reduce((a, r) => a + Number(r.avg_days ?? 0) * r.days_n, 0);
    return { name, ...counts({ total: sum('total'), delivered: sum('delivered'), in_transit: sum('in_transit'), ofd: sum('ofd'), ndr: sum('ndr'), rto: sum('rto') }), finished: sum('finished'), deliveryRate: pct(sum('delivered'), sum('finished')), avgDays: n ? Math.round((days / n) * 10) / 10 : null, onTimePct: pct(sum('in_edd'), sum('with_edd')) };
  }).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}
/** Marks the courier with the highest delivery rate, when there is more than one to compare. */
function withBest(list: ReturnType<typeof byName>) {
  const best = list.length > 1 ? list.filter((c) => c.finished >= BEST_COURIER_MIN && c.delivered > 0).sort((a, b) => b.delivered / b.finished - a.delivered / a.finished || b.delivered - a.delivered)[0] : undefined;
  return list.map((c) => ({ ...c, best: c === best }));
}
/** The product names in a parcel, each once. Capital letters and extra spaces don't make another product. The "3 more items" line of a long Shopify order is not a product name. */
const PRODUCT_NAMES = `JOIN LATERAL (SELECT lower(x.name) AS key, min(x.name) AS name FROM (SELECT regexp_replace(btrim(i.name), '\\s+', ' ', 'g') AS name FROM order_items i
    WHERE i.order_id = sh.order_id AND NOT (i.sku = 'MULTI' AND i.name ~ '^[0-9]+ more items$')) x GROUP BY 1) p ON true`;
/** A seller can have thousands of products; the dashboard lists the ones with the most parcels. */
const TOP_PRODUCTS = 50;
/** The booked parcels by customer state, product, channel and booking day. Every spelling of a state is counted under its standard name. A parcel holding two products counts for both. Days (India time) are newest first. */
async function groupedShipments(client: Pool | PoolClient, window: string, scope: string, args: unknown[]) {
  // State, channel and day are read in one pass over the parcels: each row belongs to one of the three (`kind`).
  const day = `to_char(sh.created_at ${IST}, 'YYYY-MM-DD')`;
  const split = await client.query<GroupCounts & { kind: 'state' | 'channel' | 'day' }>(groupSql(
    `CASE WHEN GROUPING(c.state) = 0 THEN 'state' WHEN GROUPING(o.channel) = 0 THEN 'channel' ELSE 'day' END AS kind,
     CASE WHEN GROUPING(c.state) = 0 THEN c.state WHEN GROUPING(o.channel) = 0 THEN o.channel::text ELSE ${day} END AS name`,
    'JOIN orders o ON o.id = sh.order_id JOIN customers c ON c.id = o.customer_id', window, scope, `GROUPING SETS ((c.state), (o.channel), (${day}))`), args);
  const products = await client.query<GroupCounts>(`${groupSql('p.key, mode() WITHIN GROUP (ORDER BY p.name) AS name', PRODUCT_NAMES, window, scope)} LIMIT ${TOP_PRODUCTS}`, args);
  const of = (kind: string) => split.rows.filter((r) => r.kind === kind);
  return {
    stateShipments: byName(of('state').map((x) => ({ ...x, name: normalizeState((x.name ?? '').trim()) || 'No state' }))),
    productShipments: byName(products.rows),
    channelShipments: byName(of('channel')),
    dailyShipments: byName(of('day')).sort((a, b) => b.name.localeCompare(a.name)),
  };
}

// ============================================================================================================
// OLD DASHBOARD CODE, kept as comments on purpose (30 Dec 2026). It is not used. Do not delete it.
// It is the code this file had before the new dashboard. To bring a part back, remove the "// " in front of it
// and put it in place of the new part.
// ============================================================================================================
//
// ---- OLD: state-wise delivery query and its result ----
//     // State-wise delivery: delivered parcels grouped by the customer's state (spelling and case normalised).
//     client.query<{ state: string; delivered: number; total: number }>(
//       `SELECT initcap(btrim(c.state)) AS state, count(*) FILTER (WHERE sh.state = 'delivered')::int AS delivered, count(*)::int AS total
//        FROM shipments sh JOIN orders o ON o.id = sh.order_id JOIN customers c ON c.id = o.customer_id
//        WHERE ${win('sh.created_at')} AND sh.state <> 'cancelled' ${al('sh')}
//        GROUP BY initcap(btrim(c.state)) HAVING count(*) FILTER (WHERE sh.state = 'delivered') > 0 ORDER BY delivered DESC, 1 LIMIT 12`, args),
//     stateDelivery: states.rows.map((x) => ({ state: x.state, delivered: Number(x.delivered), total: Number(x.total) })),
//
// ---- OLD: on time by zone query and its result ----
//     client.query<{ zone: string | null; with_edd: number; in_edd: number }>(
//       `SELECT sh.quote_snapshot->>'zone' AS zone,
//               count(*) FILTER (WHERE sh.promised_delivery_at IS NOT NULL AND sh.delivered_at IS NOT NULL)::int AS with_edd,
//               count(*) FILTER (WHERE sh.promised_delivery_at IS NOT NULL AND sh.delivered_at IS NOT NULL AND ${inTime})::int AS in_edd
//        FROM shipments sh WHERE sh.state = 'delivered' AND ${win('sh.created_at')} ${al('sh')} GROUP BY 1`, args),
//     zoneSla: ZONE_ORDER.map(([code, label]) => { const z = zones.rows.find((r) => r.zone === code); return { zone: label, delivered: z?.with_edd ?? 0, withinPromisedDatePct: z ? pct(z.in_edd, z.with_edd) : null }; }),
//
// ---- OLD: other lines that changed ----
//     client.query<{ placed: number; cancelled: number }>(
//       `SELECT count(*) FILTER (WHERE state NOT IN ('draft','cancelled'))::int AS placed, count(*) FILTER (WHERE state = 'cancelled')::int AS cancelled
//   const [prev, prevOrders, buckets, quality, zones] = await Promise.all([
//       shipped: s.shipped, finished, ndrParcels: s.ndr_hit,
