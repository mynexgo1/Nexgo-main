import { maskCustomerRows } from '../lib/permissions.js';
import { splitOrder } from './operations.js';
import { deliveryWindow, type PincodeInfo } from '../lib/serviceability.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { db, withSellerTransaction } from '../db/client.js';
import { cancelTracking, pushTracking } from '../lib/shopify.js';
import { loadBookingDetails } from '../lib/bookingDetails.js';
import { audit } from '../lib/audit.js';
import { calculateRate, paiseToAmount } from '../lib/money.js';
import { laneZone } from '../lib/zone.js';
import { requireSeller } from './seller.js';
import { requireOnboarded } from '../lib/onboarding.js';
import { laneRefusalOf, rememberLaneRefusals, type LaneRefusal } from '../lib/laneRefusals.js';
import { storage, STORAGE_NOT_CONNECTED } from '../lib/storage.js';
import { config } from '../config.js';
import { courierAdapter } from '../couriers/registry.js';
import { inBackground } from '../couriers/aggregatorLimiter.js';
import { sellerSafeMessage, BOOKING_PAUSED } from '../lib/sellerSafeError.js';
import { READY_SQL, assertOrderReady } from '../lib/orderReadiness.js';
import { assertNoOpenBooking, beginAttempt, bookingInProgress, bookingOutcomeUnknown, bookingUnconfirmed, isAmbiguous, markAccepted, settleAttempt, waitWhileBusy, type Attempt } from '../lib/bookingAttempts.js';
import type { CourierBookingRequest, CourierBookingResult } from '../couriers/types.js';
import { pausedAggregatorIds } from '../lib/aggregatorBalance.js';
import { invalidateMetrics } from '../lib/metrics.js';
import { pickupPendingSql } from '../lib/metrics.js';
import { notifyFunds } from '../lib/notify.js';

const uuid = z.string().uuid();
const bookingInput = z.object({ orderId: uuid, providerCode: z.string().regex(/^[a-z0-9-]{2,64}$/), serviceCode: z.string().regex(/^[a-z0-9-]{2,64}$/) });
function principal(request: FastifyRequest) { if (!request.principal) throw Object.assign(new Error('Authentication required'), { statusCode: 401 }); return request.principal; }

type Rate = { overweight_mode: string; provider_id: string; provider_code: string; aggregator: string | null; provider_name: string; service_id: string; service_code: string; service_name: string; base_weight_g: number; base_price_paise: number; additional_weight_g: number; additional_price_paise: number; cod_fee_paise: number; fuel_surcharge_bps: number; cod_percent_bps: number; rto_base_price_paise: number | null; rto_additional_price_paise: number | null; payment_mode: 'prepaid' | 'cod'; cod_amount_paise: number; total_weight_g: number; destination_pincode: string };

// Best effort: tells Shopify the order shipped (AWB + courier) once the booking has committed. Never fails the booking.
export async function pushTrackingForShipment(sellerId: string, orderId: string, awb: string) {
  const row = await db.query<{ id: string; name: string }>('SELECT s.id, cp.name FROM shipments s JOIN courier_providers cp ON cp.id=s.provider_id WHERE s.awb=$1 AND s.seller_id=$2', [awb, sellerId]);
  await pushTracking(sellerId, orderId, awb, row.rows[0]?.name ?? 'NEXGO', row.rows[0]?.id);
}

// Columns that are NEXGO/aggregator internals (price snapshot with the aggregator name and its shipment id, idempotency key, internal ids). Sellers never need them, and the browser's Network tab shows every response.
const INTERNAL_SHIPMENT_FIELDS = ['quote_snapshot', 'idempotency_key', 'provider_shipment_id', 'channel_fulfillment_id', 'provider_id', 'service_id'] as const;
export function publicShipment<T extends Record<string, unknown>>(row: T): Omit<T, (typeof INTERNAL_SHIPMENT_FIELDS)[number]> {
  const copy: Record<string, unknown> = { ...row }; for (const f of INTERNAL_SHIPMENT_FIELDS) delete copy[f]; return copy as Omit<T, (typeof INTERNAL_SHIPMENT_FIELDS)[number]>;
}

// One booking, inside the caller's seller transaction (wallet-checked, idempotent on the key).
// 402 with a code the screens recognise: a seller with a debit limit is told the limit is reached (a different cause from an empty wallet).
const noFunds = (kind: 'limit' | 'balance' = 'balance') => Object.assign(new Error(kind === 'limit' ? 'Debit limit reached: you cannot push more orders until you recharge your wallet.' : 'Insufficient wallet balance. Recharge your wallet to book this shipment.'), { statusCode: 402, code: kind === 'limit' ? 'DEBIT_LIMIT_REACHED' : 'INSUFFICIENT_BALANCE' });
/** false when the wallet (plus the seller's debit limit) covers this amount; otherwise why not: 'limit' (the seller has a debit limit and it is used up) or 'balance'. */
async function fundsShort(client: PoolClient, sellerId: string, amountPaise: number) {
  const balance = await client.query<{ balance_paise: string }>(`SELECT COALESCE(SUM(CASE WHEN entry_type IN ('credit','release') THEN amount_paise WHEN entry_type IN ('debit','hold') THEN -amount_paise ELSE amount_paise END),0)::bigint AS balance_paise FROM wallet_entries WHERE seller_id=$1`, [sellerId]);
  const debitLimit = Number((await client.query<{ l: string }>('SELECT wallet_debit_limit_paise AS l FROM sellers WHERE id=$1', [sellerId])).rows[0]?.l ?? 0);
  if (Number(balance.rows[0].balance_paise) + debitLimit >= amountPaise) return false;
  return debitLimit > 0 ? ('limit' as const) : ('balance' as const);
}

/**
 * A booking in three steps, so no database connection is held while the courier works (a booking is several seconds at the aggregator):
 *   1. prepareBooking  (quick)                  price, courier rules, a first look at the wallet, everything the courier needs, and a durable "booking started"
 *                                               record (booking_attempts), so a lost answer or a crash can never lose or repeat a booking
 *   2. callCourier     (slow, NO connection)    the aggregator books the parcel; its AWB is stored at once
 *   3. recordBooking   (quick, all the writes)  wallet lock, funds re-checked, shipment + debit + events in one transaction
 * bookDetached() runs the three. Whatever is left open is finished by lib/bookingReconciler.ts.
 */
export type BookingContext = { input: z.infer<typeof bookingInput>; key: string; zone: string; selection: Rate; price: ReturnType<typeof calculateRate>; details: Awaited<ReturnType<typeof loadBookingDetails>>; promisedDays: number };

/** The plain reason a courier cannot be used for an order (the same rules as the query in prepareBooking, asked one by one). Only runs when booking was refused. */
async function whyNotBookable(client: PoolClient, sellerId: string, input: z.infer<typeof bookingInput>, zone: string): Promise<string> {
  const r = (await client.query<{ order_state: string; payment_mode: string; weight: number; courier: string; active: boolean; mapped: boolean; supports_cod: boolean; access: string | null; cod_enabled: boolean | null; blocked: boolean; has_card: boolean; has_rate: boolean }>(
    `SELECT o.state::text AS order_state, o.payment_mode::text AS payment_mode, GREATEST(o.total_weight_g,o.volumetric_weight_g) AS weight, cp.name AS courier, (cs.is_active AND cp.integration_state='live') AS active, (cp.aggregator IS NULL OR cs.external_service_id IS NOT NULL) AS mapped, cp.supports_cod, sca.state::text AS access, sca.cod_enabled,
            (EXISTS (SELECT 1 FROM seller_pincode_blocks sb WHERE sb.seller_id=o.seller_id AND (sb.service_id IS NULL OR sb.service_id=cs.id) AND sb.pincode=c.pincode) OR EXISTS (SELECT 1 FROM platform_pincode_blocks pb WHERE pb.pincode=c.pincode)
              OR EXISTS (SELECT 1 FROM courier_pincode_rules b WHERE b.service_id=cs.id AND b.rule_type='blocked' AND c.pincode LIKE b.destination_prefix || '%')
              OR (EXISTS (SELECT 1 FROM courier_pincode_rules w WHERE w.service_id=cs.id AND w.rule_type='allowed') AND NOT EXISTS (SELECT 1 FROM courier_pincode_rules w WHERE w.service_id=cs.id AND w.rule_type='allowed' AND c.pincode LIKE w.destination_prefix || '%'))) AS blocked,
            card.id IS NOT NULL AS has_card, EXISTS (SELECT 1 FROM rate_card_rates rcr WHERE rcr.rate_card_id=card.id AND rcr.service_id=cs.id AND rcr.zone_code IN ($5,'national') AND rcr.min_weight_g<=GREATEST(o.total_weight_g,o.volumetric_weight_g)) AS has_rate
       FROM orders o JOIN customers c ON c.id=o.customer_id JOIN courier_services cs ON cs.code=$4 JOIN courier_providers cp ON cp.id=cs.provider_id AND cp.code=$3 LEFT JOIN seller_courier_access sca ON sca.seller_id=o.seller_id AND sca.service_id=cs.id
       LEFT JOIN LATERAL (SELECT id FROM rate_cards WHERE seller_id=o.seller_id AND state='active' AND effective_from<=now() AND (effective_to IS NULL OR effective_to>now()) ORDER BY effective_from DESC LIMIT 1) card ON true
      WHERE o.id=$1 AND o.seller_id=$2`, [input.orderId, sellerId, input.providerCode, input.serviceCode, zone])).rows[0];
  if (!r) return 'This courier was not found. Choose another courier.';
  if (r.order_state !== 'ready_to_ship') return r.order_state === 'booked' ? 'This order already has a courier.' : `This order is ${r.order_state.replace(/_/g, ' ')}, so it cannot be booked.`;
  if (!r.active) return `${r.courier} is switched off right now. Choose another courier.`;
  if (!r.mapped) return `${r.courier} is not set up for booking yet (no courier id from the courier network). Choose another courier.`;
  if (r.access !== 'enabled') return `${r.courier} is not enabled for your account. Choose another courier or contact support.`;
  if (r.payment_mode === 'cod' && !(r.supports_cod && r.cod_enabled)) return `${r.courier} does not take cash on delivery for your account. Switch the order to prepaid or choose another courier.`;
  if (r.blocked) return `${r.courier} does not deliver to this pincode. Choose another courier.`;
  if (!r.has_card) return 'No rate card is set for your account yet. Please contact support.';
  if (!r.has_rate) return `${r.courier} has no rate for a ${(r.weight / 1000).toFixed(2)} kg parcel on this route. Choose another courier or contact support.`;
  return `${r.courier} cannot take this order. Choose another courier.`;
}

export async function prepareBooking(client: PoolClient, p: ReturnType<typeof principal>, input: z.infer<typeof bookingInput>, key: string): Promise<{ replay: true; shipment: Record<string, unknown> } | { replay: false; ctx: BookingContext }> {
    const previous = await client.query('SELECT * FROM shipments WHERE seller_id=$1 AND idempotency_key=$2', [p.sellerId, key]); if (previous.rows[0]) return { replay: true as const, shipment: previous.rows[0] };
    // The order row is locked until this transaction (which also records the booking attempt) ends: an edit or a cancel that starts now waits and then sees
    // the attempt, so the courier can never be given details the seller is changing at that moment.
    const locked = (await client.query<{ seller_state: string; wh_active: boolean; wh_name: string }>(
      `SELECT sl.state::text AS seller_state, w.is_active AS wh_active, w.name AS wh_name FROM orders o JOIN sellers sl ON sl.id = o.seller_id JOIN warehouses w ON w.id = o.warehouse_id WHERE o.id = $1 AND o.seller_id = $2 FOR UPDATE OF o`, [input.orderId, p.sellerId])).rows[0];
    if (!locked) throw Object.assign(new Error('Order not found'), { statusCode: 404 });
    if (locked.seller_state === 'suspended') throw Object.assign(new Error('This account is suspended, so no new shipments can be booked. Please contact support.'), { statusCode: 403, code: 'SELLER_SUSPENDED' });
    if (!locked.wh_active) throw Object.assign(new Error(`The pickup warehouse "${locked.wh_name}" is switched off. Switch it on in Settings > Warehouse, or move the order to another warehouse.`), { statusCode: 422, code: 'WAREHOUSE_INACTIVE' });
    if ((await client.query('SELECT 1 FROM shipments WHERE seller_id=$1 AND order_id=$2', [p.sellerId, input.orderId])).rows[0]) throw await alreadyBooked(p.sellerId, input.orderId);
    await assertOrderReady(client, p.sellerId, input.orderId); // BEFORE any quote, wallet check or courier call (ORD-004, BOOK-010)
    const lane = await client.query<{ wc: string; ws: string; cc: string; cs: string }>(`SELECT COALESCE(wp.city, w.city) AS wc, COALESCE(wp.state, w.state) AS ws, COALESCE(p.city, c.city) AS cc, COALESCE(p.state, c.state) AS cs FROM orders o JOIN warehouses w ON w.id=o.warehouse_id JOIN customers c ON c.id=o.customer_id LEFT JOIN pincodes p ON p.pincode=c.pincode LEFT JOIN pincodes wp ON wp.pincode=w.pincode WHERE o.id=$1 AND o.seller_id=$2`, [input.orderId, p.sellerId]);
    const zone = lane.rows[0] ? laneZone({ city: lane.rows[0].wc, state: lane.rows[0].ws }, { city: lane.rows[0].cc, state: lane.rows[0].cs }) : 'rest_of_india';
    const rate = await client.query<Rate>(`SELECT cp.id AS provider_id,cp.code AS provider_code,cp.aggregator,cp.name AS provider_name,cs.id AS service_id,cs.code AS service_code,cs.display_name AS service_name,rcr.overweight_mode,rcr.base_weight_g,rcr.base_price_paise,rcr.additional_weight_g,rcr.additional_price_paise,rcr.cod_fee_paise,rcr.fuel_surcharge_bps,rcr.cod_percent_bps,rcr.rto_base_price_paise,rcr.rto_additional_price_paise,o.payment_mode,o.cod_amount_paise,GREATEST(o.total_weight_g,o.volumetric_weight_g) AS total_weight_g,c.pincode AS destination_pincode FROM orders o JOIN customers c ON c.id=o.customer_id JOIN seller_courier_access sca ON sca.seller_id=o.seller_id AND sca.state='enabled' JOIN courier_services cs ON cs.id=sca.service_id AND cs.is_active JOIN courier_providers cp ON cp.id=cs.provider_id AND cp.integration_state='live' AND (cp.aggregator IS NULL OR cs.external_service_id IS NOT NULL) JOIN LATERAL (SELECT id FROM rate_cards WHERE seller_id=o.seller_id AND state='active' AND effective_from<=now() AND (effective_to IS NULL OR effective_to>now()) ORDER BY effective_from DESC LIMIT 1) card ON true JOIN rate_card_rates rcr ON rcr.rate_card_id=card.id AND rcr.service_id=cs.id AND rcr.zone_code IN ($5,'national') AND rcr.min_weight_g<=GREATEST(o.total_weight_g,o.volumetric_weight_g) WHERE o.id=$1 AND o.seller_id=$2 AND o.state='ready_to_ship' AND cp.code=$3 AND cs.code=$4 AND (o.payment_mode='prepaid' OR (sca.cod_enabled=true AND cp.supports_cod)) AND NOT EXISTS (SELECT 1 FROM seller_pincode_blocks sb WHERE sb.seller_id=o.seller_id AND (sb.service_id IS NULL OR sb.service_id=cs.id) AND sb.pincode=c.pincode) AND NOT EXISTS (SELECT 1 FROM platform_pincode_blocks pb WHERE pb.pincode=c.pincode) AND NOT EXISTS (SELECT 1 FROM courier_pincode_rules blocked WHERE blocked.service_id=cs.id AND blocked.rule_type='blocked' AND c.pincode LIKE blocked.destination_prefix || '%') AND (NOT EXISTS (SELECT 1 FROM courier_pincode_rules allowed WHERE allowed.service_id=cs.id AND allowed.rule_type='allowed') OR EXISTS (SELECT 1 FROM courier_pincode_rules allowed WHERE allowed.service_id=cs.id AND allowed.rule_type='allowed' AND c.pincode LIKE allowed.destination_prefix || '%')) ORDER BY (rcr.zone_code=$5) DESC, rcr.min_weight_g DESC LIMIT 1`, [input.orderId, p.sellerId, input.providerCode, input.serviceCode, zone]);
    const selection = rate.rows[0]; if (!selection) throw Object.assign(new Error(await whyNotBookable(client, p.sellerId, input, zone)), { statusCode: 422 });
    // The rate card of this courier says heavier parcels ship in parts of the base weight: nothing is booked here, the caller splits the order and books each part.
    // total_weight_g here is the billed weight (box size included), the same weight the quote splits by.
    if (selection.overweight_mode === 'split' && selection.total_weight_g > selection.base_weight_g) {
      throw Object.assign(new Error(`${selection.provider_name} ships parcels heavier than ${selection.base_weight_g} g in parts.`), { statusCode: 409, code: 'SPLIT_REQUIRED', maxPartG: selection.base_weight_g });
    }
    const pinLane = (await client.query<{ is_oda: boolean; cod_available: boolean; serves_oda: boolean; zone: string | null; city: string | null; state: string | null; is_active: boolean | null; typical_delivery_days: number | null; max_delivery_days: number | null }>(`SELECT p.is_oda, p.cod_available, cs.serves_oda, p.zone, p.city, p.state, p.is_active, cs.typical_delivery_days, cs.max_delivery_days FROM courier_services cs LEFT JOIN pincodes p ON p.pincode=$1 WHERE cs.id=$2`, [selection.destination_pincode, selection.service_id])).rows[0];
    const promisedDays = 1 + deliveryWindow({ typical: pinLane?.typical_delivery_days ?? null, max: pinLane?.max_delivery_days ?? null }, pinLane?.zone ? { pincode: selection.destination_pincode, city: pinLane.city ?? '', state: pinLane.state ?? '', zone: pinLane.zone as PincodeInfo['zone'], cod_available: pinLane.cod_available, is_oda: pinLane.is_oda, is_active: pinLane.is_active ?? true } : null, null).maxDays;
    if (pinLane?.is_active === false) throw Object.assign(new Error('This pincode is currently suspended. No courier delivers there right now.'), { statusCode: 422 }); // the same rule as the quote
    if (pinLane?.is_oda && !pinLane.serves_oda) throw Object.assign(new Error('This courier does not deliver to this pincode (out of delivery area). Choose another courier.'), { statusCode: 422 });
    if (selection.payment_mode === 'cod' && pinLane && pinLane.cod_available === false) throw Object.assign(new Error('Cash on delivery is not available at this pincode. Switch the order to prepaid or choose another courier.'), { statusCode: 422 });
    const price = calculateRate(selection, selection.total_weight_g || 1, selection.payment_mode === 'cod', selection.cod_amount_paise || 0);
    // A quick look at the wallet before the (slow) courier call; it is checked again under the wallet lock once the courier has answered.
    const short = await fundsShort(client, p.sellerId, price.totalWithGstPaise);
    if (short) throw noFunds(short);
    const details = await loadBookingDetails(client, p.sellerId, input.orderId, selection.service_id);
    return { replay: false, ctx: { input, key, zone, selection, price, details, promisedDays } };
}

export function courierRequest({ selection, details, input }: BookingContext): CourierBookingRequest {
  return { details, reference: input.orderId, destinationPincode: selection.destination_pincode, weightG: Math.max(selection.total_weight_g, 1), baseWeightG: selection.base_weight_g, paymentMode: selection.payment_mode, codAmountPaise: selection.payment_mode === 'cod' ? selection.cod_amount_paise : 0 };
}
export async function callCourier(ctx: BookingContext) {
  const { selection, details } = ctx;
  try {
    return await courierAdapter(selection.aggregator, selection.provider_code).book(courierRequest(ctx));
  } catch (e) {
      // The aggregator said this courier does not serve the lane: tag the error so the caller can remember it (after the rollback).
      // The weight is the billed one (box size included), as in the quotes: the actual weight would hide the courier for small light parcels too.
      if ((e as { laneRefusal?: boolean }).laneRefusal) Object.assign(e as object, { lane: { serviceId: selection.service_id, pickup: details.warehouse.pincode, destination: selection.destination_pincode, weightG: Math.max(details.package.weightG, details.package.volumetricWeightG) } satisfies LaneRefusal });
      throw e;
    }
}

/** The courier holds a booking NEXGO must not keep: the caller undoes it at the courier once this transaction has rolled back (no lock is held meanwhile). */
const mustUndo = (e: Error) => Object.assign(e, { undoCourier: true });
export async function completeBooking(client: PoolClient, p: ReturnType<typeof principal>, requestId: string, ctx: BookingContext, providerBooking: CourierBookingResult, attemptId: string): Promise<{ shipment: Record<string, unknown>; replay: boolean }> {
  const { input, key, zone, selection, price, promisedDays } = ctx;
    const order = (await client.query<{ state: string }>('SELECT state::text FROM orders WHERE id=$1 AND seller_id=$2 FOR UPDATE', [input.orderId, p.sellerId])).rows[0];
    const existing = (await client.query('SELECT * FROM shipments WHERE order_id=$1 AND seller_id=$2', [input.orderId, p.sellerId])).rows[0];
    if (existing && existing.awb === providerBooking.awb) { await settleAttempt(attemptId, 'recorded', undefined, client); return { shipment: existing, replay: true }; } // already recorded
    if (existing || !order || order.state !== 'ready_to_ship') throw mustUndo(Object.assign(new Error('The order changed while the courier was booking it, so that booking is being undone. Nothing was charged.'), { statusCode: 409, code: 'ORDER_CHANGED' }));
    const shipment = await client.query(`INSERT INTO shipments (seller_id,order_id,provider_id,service_id,awb,chargeable_weight_g,shipping_charge_paise,quote_snapshot,idempotency_key,destination_pincode,destination_city,promised_delivery_at,pickup_deadline_at) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,cu.pincode,cu.city,now()+make_interval(days => $10::int),now()+interval '24 hours' FROM orders o JOIN customers cu ON cu.id=o.customer_id WHERE o.id=$2 RETURNING *`, [p.sellerId, input.orderId, selection.provider_id, selection.service_id, providerBooking.awb, Math.max(selection.total_weight_g, 1), price.totalPaise, JSON.stringify({ zone, provider: selection.provider_code, providerShipmentId: providerBooking.providerShipmentId, service: selection.service_code, destinationPincode: selection.destination_pincode, paymentMode: selection.payment_mode, price }), key, promisedDays]);
    await client.query('UPDATE shipments SET provider_shipment_id=$1, routing_code=$3 WHERE id=$2', [providerBooking.providerShipmentId, shipment.rows[0].id, providerBooking.routingCode ?? null]);
    if (providerBooking.pickupHubId) await client.query('INSERT INTO courier_pickup_hubs (warehouse_id,aggregator,seller_id,external_hub_id) SELECT o.warehouse_id,$2,$3,$4 FROM orders o WHERE o.id=$1 ON CONFLICT (warehouse_id, aggregator) DO UPDATE SET external_hub_id=EXCLUDED.external_hub_id', [input.orderId, selection.aggregator, p.sellerId, providerBooking.pickupHubId]);
    await client.query("UPDATE orders SET state='booked',updated_at=now() WHERE id=$1", [input.orderId]);
    await client.query("INSERT INTO shipment_events (shipment_id,state,occurred_at,description,source) VALUES ($1,'booked',now(),'Shipment booked successfully','booking')", [shipment.rows[0].id]);
    await audit(client, { sellerId: p.sellerId, actorUserId: p.userId, action: 'shipment.booked', targetType: 'shipment', targetId: shipment.rows[0].id, requestId, metadata: { orderId: input.orderId, awb: shipment.rows[0].awb, amount: paiseToAmount(price.totalPaise) } });
    await settleAttempt(attemptId, 'recorded', undefined, client); // in the same transaction as the shipment and the debit
    // The wallet lock comes LAST: it is held until COMMIT and every booking of this seller queues on it, so only the funds check and the debit run
    // under it (it used to be taken before all the inserts above, and a 1,000-order batch spent most of its database time waiting for it).
    // Two concurrent bookings still cannot both spend the same balance: each re-reads it under the lock.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`wallet:${p.sellerId}`]);
    const stillShort = await fundsShort(client, p.sellerId, price.totalWithGstPaise);
    if (stillShort) throw mustUndo(noFunds(stillShort)); // another booking used the money while this one was with the courier: nothing may ship unpaid (all of the above rolls back)
    await client.query(`INSERT INTO wallet_entries (seller_id,entry_type,amount_paise,gst_paise,reference_type,reference_id,idempotency_key,description)
      VALUES ($1,'debit',$2,$6,'shipment',$3,$4,$5)`, [p.sellerId, price.totalWithGstPaise, shipment.rows[0].id, `shipment-booking:${key}`, `Shipping charge for ${shipment.rows[0].awb}`, price.gstPaise]);
    return { shipment: shipment.rows[0], replay: false };
}

/** Step 3: records a booking the courier accepted. If NEXGO must not keep it, it is undone at the courier (and kept on the list until the courier confirms). */
export async function recordBooking(p: ReturnType<typeof principal>, requestId: string, ctx: BookingContext, attemptId: string, booking: CourierBookingResult) {
  try {
    const done = await withSellerTransaction(p.sellerId, (client) => completeBooking(client, p, requestId, ctx, booking, attemptId));
    invalidateMetrics(p.sellerId); // the new booking shows in this seller's figures at once
    // The label's routing code is fetched AFTER the booking is answered (one courier call fewer while the seller waits); the label page also fills it if this misses.
    const shipmentId = (done as { shipment?: { id?: string } })?.shipment?.id;
    if (!booking.routingCode && shipmentId) void inBackground(() => fillRoutingCodes(p.sellerId, [shipmentId], 0)); // background lane: never slows the next bookings of a batch
    return done;
  } catch (e) {
    if ((e as { undoCourier?: boolean }).undoCourier) {
      try { await courierAdapter(ctx.selection.aggregator, ctx.selection.provider_code).cancel(booking.providerShipmentId ?? booking.awb); await settleAttempt(attemptId, 'cancelled', (e as Error).message); }
      catch (cancelError) { await settleAttempt(attemptId, 'cancel_needed', (e as Error).message); console.error(JSON.stringify({ evt: 'booking.undo_pending', awb: booking.awb, reason: (cancelError as Error).message })); }
    } else console.error(JSON.stringify({ evt: 'booking.not_recorded', awb: booking.awb, reason: (e as Error).message, next: 'the reconciler records it' }));
    throw e;
  }
}

/** One booking with no connection held during the courier call, so many run at once. Safe to retry: the key makes it idempotent and one order has one open attempt. */
async function bookDetachedInner(p: ReturnType<typeof principal>, requestId: string, input: z.infer<typeof bookingInput>, key: string, resolveOpen = true): Promise<{ shipment: Record<string, unknown>; replay: boolean }> {
  const t0 = Date.now();
  const prep = await withSellerTransaction(p.sellerId, async (client) => {
    const ready = await prepareBooking(client, p, input, key);
    if (ready.replay) return ready;
    const begun = await beginAttempt(client, { sellerId: p.sellerId, userId: p.userId, orderId: input.orderId, aggregator: ready.ctx.selection.aggregator, providerCode: input.providerCode, serviceCode: input.serviceCode, key, context: ready.ctx });
    return { replay: false as const, ctx: ready.ctx, begun };
  });
  if (prep.replay) return { shipment: prep.shipment, replay: true };
  const { ctx, begun } = prep;
  if (begun.kind === 'busy') { // a double click, another tab or the queue is booking this order right now: wait for that answer
    await waitWhileBusy(begun.attempt.id);
    const won = (await db.query('SELECT * FROM shipments WHERE seller_id=$1 AND order_id=$2', [p.sellerId, input.orderId])).rows[0];
    if (won && won.idempotency_key === key) return { shipment: won, replay: true };
    if (won) throw await alreadyBooked(p.sellerId, input.orderId);
    throw bookingInProgress();
  }
  if (begun.kind === 'open') { // an earlier booking with another courier is unresolved: ask that courier now, so the seller is not kept waiting when it can answer
    if (begun.attempt.state === 'needs_review') { const { bookingInReview } = await import('../lib/bookingAttempts.js'); throw bookingInReview(); }
    if (!resolveOpen || begun.attempt.state === 'cancel_needed') throw bookingUnconfirmed();
    const { resolveAttempt } = await import('../lib/bookingReconciler.js');
    const outcome = await resolveAttempt(begun.attempt).catch(() => 'open' as const);
    if (outcome === 'recorded') throw await alreadyBooked(p.sellerId, input.orderId);
    if (outcome === 'open') throw bookingUnconfirmed();
    return bookDetachedInner(p, requestId, input, key, false); // released: the order is free
  }
  if (begun.kind === 'resume') return recordBooking(p, requestId, begun.attempt.context as unknown as BookingContext, begun.attempt.id, attemptBooking(begun.attempt));
  let booking: CourierBookingResult;
  const t1 = Date.now();
  try { booking = await callCourier(ctx); }
  catch (e) {
    if (!isAmbiguous(e)) { await settleAttempt(begun.id, 'refused', (e as Error).message); throw e; }
    await settleAttempt(begun.id, 'unknown', (e as Error).message);
    console.error(JSON.stringify({ evt: 'booking.outcome_unknown', orderId: input.orderId, reason: ((e as { detail?: string }).detail ?? (e as Error).message).slice(0, 200) }));
    throw bookingOutcomeUnknown(); // neither failed nor booked: the reconciler finds out
  }
  const t2 = Date.now();
  await markAccepted(begun.id, booking);
  const done = await recordBooking(p, requestId, ctx, begun.id, booking);
  // Where a booking's time goes: our side before the courier, the courier, our side after it. Read with: docker compose logs worker | grep booking.timing
  console.log(JSON.stringify({ evt: 'booking.timing', prepareMs: t1 - t0, courierMs: t2 - t1, recordMs: Date.now() - t2 }));
  return done;
}
const attemptBooking = (a: Attempt): CourierBookingResult => ({ awb: a.awb!, providerShipmentId: a.provider_shipment_id ?? a.awb!, labelAvailable: true, routingCode: a.routing_code ?? undefined, pickupHubId: a.pickup_hub_id ?? undefined });
async function alreadyBooked(sellerId: string, orderId: string) {
  const won = await db.query<{ awb: string; name: string }>('SELECT s.awb, cp.name FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id WHERE s.seller_id = $1 AND s.order_id = $2', [sellerId, orderId]).then((r) => r.rows[0]).catch(() => undefined);
  return Object.assign(new Error(`This order was just booked by another request${won ? ` (AWB ${won.awb}, ${won.name})` : ''}. Nothing was charged twice. Refresh Track to see it.`), { statusCode: 409, code: 'ORDER_ALREADY_BOOKED' });
}

// ready = nothing is wrong with the order itself, so a courier can be assigned (same checks as diagnose() in lib/failedOrders.js).
// READY_SQL and assertOrderReady live in lib/orderReadiness.ts (the order routes need them too); re-exported here for the modules that import them from this file.
export { READY_SQL, assertOrderReady, assertNoOpenBooking };

/** The seller's courier priority list (Settings > Courier rules) as a ranking function: lower = tried first; unlisted couriers last. */
export type CourierRank = (name: string, code: string) => number;
/** bookDetachedInner plus: a booking refused for lack of money (empty wallet or debit limit used up) tells the seller once an hour in their notifications. */
export async function bookDetached(p: ReturnType<typeof principal>, requestId: string, input: z.infer<typeof bookingInput>, key: string) {
  try { return await bookDetachedInner(p, requestId, input, key); }
  catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'DEBIT_LIMIT_REACHED' || code === 'INSUFFICIENT_BALANCE') void notifyFunds(p.sellerId, (e as Error).message);
    // Another request booked this very order a moment earlier (two tabs, a double click with a new key, the queue and a manual booking at once): the database allows
    // one shipment per order, so this attempt loses. Say exactly that, with the AWB, instead of the generic "this record already exists" (BOOK-002).
    if (code === '23505' && (e as { table?: string }).table === 'shipments') throw await alreadyBooked(p.sellerId, input.orderId); // whichever unique index fired first
    throw e;
  }
}

export async function loadCourierRank(sellerId: string): Promise<CourierRank> {
    const prefs = await withSellerTransaction(sellerId, async (client) => (await client.query<{ rules: Record<string, unknown> | null }>(`SELECT preferences->'courier-rules' AS rules FROM seller_preferences WHERE seller_id = $1`, [sellerId])).rows[0]?.rules ?? {});
    const priority = [1, 2, 3, 4, 5, 6].map((n) => String(prefs[`priority${n}`] ?? '').toLowerCase().replace(/[^a-z]/g, '')).filter((x) => x && x !== 'notset');
    return (name: string, code: string) => { const key = `${name}${code}`.toLowerCase().replace(/[^a-z]/g, ''); const i = priority.findIndex((x) => key.includes(x) || (x === 'xb' && key.includes('xpressbees'))); return i < 0 ? priority.length : i; };
}

/** The chosen courier's rate card says heavier parcels ship in parts: split the order, then book each part with that same courier (each is its own shipment and charge). */
async function bookSplit(p: { userId: string; sellerId: string; role: string; permissions: string[] | null }, requestId: string, orderId: string, maxPartG: number, courier: { pcode: string; scode: string; pname: string }, rank: CourierRank): Promise<AssignOutcome> {
  const started = Date.now();
  let parts: { id: string; orderNumber: string }[];
  try { parts = await splitOrder(p as Parameters<typeof splitOrder>[0], requestId, orderId, maxPartG); }
  catch (e) { return { ok: false, error: sellerSafeMessage((e as Error).message), ms: Date.now() - started }; }
  const done: { orderNumber: string; awb?: string; error?: string }[] = [];
  for (const part of parts) {
    const r = await assignOneOrder(p, requestId, part.id, { providerCode: courier.pcode, serviceCode: courier.scode, rank });
    done.push({ orderNumber: part.orderNumber, awb: r.awb, error: r.ok ? undefined : r.error });
  }
  const failed = done.filter((x) => !x.awb);
  const awbs = done.filter((x) => x.awb).map((x) => x.awb).join(', ');
  if (!failed.length) return { ok: true, awb: awbs, courier: `${courier.pname} (${parts.length} parcels)`, ms: Date.now() - started, split: done };
  return { ok: false, awb: awbs || undefined, error: `Split into ${parts.length} parcels (${parts.map((x) => x.orderNumber).join(', ')}): ${done.length - failed.length} booked, ${failed.length} not: ${failed[0].error}. The parcels not booked wait in Ready to ship.`, ms: Date.now() - started, split: done };
}

export type AssignOutcome = { ok: boolean; awb?: string; courier?: string; error?: string; ms: number; pending?: boolean; already?: boolean; split?: { orderNumber: string; awb?: string; error?: string }[] };

/**
 * Books ONE order: tries the seller's couriers in priority order (or only the chosen one) and stops at the first that books.
 * Used by POST /v1/shipments/auto-assign and by the background assignment worker, so both behave identically.
 * Never throws: a failure comes back as { ok: false, error }.
 */
export async function assignOneOrder(p: { userId: string; sellerId: string; role: string; permissions: string[] | null }, requestId: string, orderId: string, opts: { providerCode?: string; serviceCode?: string; rank: CourierRank }): Promise<AssignOutcome> {
  const { providerCode, serviceCode, rank } = opts;
  const refusals: { lane: LaneRefusal; reason: string }[] = [];
  const started = Date.now();
  try {
    // Step 1, a short transaction: the order can still be assigned, and the couriers to try in order.
    const planned = await withSellerTransaction(p.sellerId, async (client) => {
      const order = await client.query<{ state: string }>('SELECT state::text FROM orders WHERE id = $1 AND seller_id = $2 FOR UPDATE', [orderId, p.sellerId]);
      if (!order.rows[0]) return { ok: false as const, error: 'Order not found' };
      if (order.rows[0].state === 'booked') {
        const had = (await client.query<{ awb: string; name: string }>('SELECT s.awb, cp.name FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id WHERE s.order_id = $1 AND s.seller_id = $2', [orderId, p.sellerId])).rows[0];
        return had ? { ok: false as const, already: { awb: had.awb, courier: had.name } } : { ok: false as const, error: 'Already assigned to a courier' };
      }
      if (!['new', 'ready_to_ship'].includes(order.rows[0].state)) return { ok: false as const, error: `Order is ${order.rows[0].state}` };
      // An incomplete order is refused here, BEFORE its state changes and before any courier is asked (it used to be moved to ready_to_ship first).
      try { await assertOrderReady(client, p.sellerId, orderId); } catch (e) { return { ok: false as const, error: sellerSafeMessage((e as Error).message) }; }
      if (order.rows[0].state === 'new') await client.query(`UPDATE orders SET state = 'ready_to_ship', updated_at = now() WHERE id = $1`, [orderId]);
      const services = await client.query<{ pcode: string; pname: string; scode: string; agg: string | null }>(
        `SELECT cp.code AS pcode, cp.name AS pname, cs.code AS scode, cp.aggregator AS agg FROM seller_courier_access sca JOIN courier_services cs ON cs.id = sca.service_id AND cs.is_active JOIN courier_providers cp ON cp.id = cs.provider_id AND cp.integration_state = 'live' AND (cp.aggregator IS NULL OR cs.external_service_id IS NOT NULL) WHERE sca.seller_id = $1 ORDER BY cp.name, cs.display_name`, [p.sellerId]);
      const ordered = services.rows.filter((c) => !providerCode || (c.pcode === providerCode && (!serviceCode || c.scode === serviceCode))).sort((a, b) => rank(a.pname, a.pcode) - rank(b.pname, b.pcode));
      if (!ordered.length) return { ok: false as const, error: providerCode ? 'The courier you chose is not enabled for this account' : 'No courier is enabled for this account' };
      return { ok: true as const, ordered };
    });
    if (!planned.ok && 'already' in planned && planned.already) return { ok: true, already: true, awb: planned.already.awb, courier: planned.already.courier, ms: Date.now() - started }; // booked before (a retry, another tab, the reconciler): fine, nothing charged again
    if (!planned.ok) return { ok: false, error: (planned as { error: string }).error, ms: Date.now() - started };
    // Step 2, one courier at a time: every attempt is its own booking (no connection held while the aggregator works), so a refused
    // courier leaves nothing behind and the next one is tried.
    let lastError = 'No serviceable courier for this order';
    const said = new Map<string, string>(); // reason -> the first courier that gave it
    // Failover between aggregators: a courier whose aggregator has no balance left is skipped without a single call, and one that refuses for balance
    // while being tried is skipped for the rest of this order. Only when no courier on a funded aggregator is left does the order wait (BOOKING_PAUSED).
    // (An aggregator counts as refusing only because it really refused a booking recently, never because of its balance figure.) When EVERY courier of this
    // order is on a refusing aggregator they are all tried anyway: that attempt is the trial that finds out whether the aggregator accepts again.
    const pausedAggs = await pausedAggregatorIds();
    const funded = planned.ordered.filter((c) => !(c.agg && pausedAggs.has(c.agg)));
    const toTry = funded.length ? funded : planned.ordered;
    let splitLater: (() => Promise<AssignOutcome>) | null = null;
    let skippedForBalance = funded.length < planned.ordered.length;
    for (const c of toTry) {
      try {
        const booked = await bookDetached(p, requestId, { orderId, providerCode: c.pcode, serviceCode: c.scode }, `auto-assign:${orderId}:${c.pcode}:${c.scode}`);
        const awb = booked.shipment.awb as string;
        void pushTrackingForShipment(p.sellerId, orderId, awb).catch((e) => console.error('Storefront tracking push failed', (e as Error).message)); // best effort: never holds the booking
        console.log(JSON.stringify({ evt: 'assign.done', ms: Date.now() - started, courier: c.pcode }));
        return { ok: true, awb, courier: c.pname, ms: Date.now() - started };
      } catch (e) {
        if ((e as { code?: string }).code === 'SPLIT_REQUIRED') {
          const inParts = () => bookSplit(p, requestId, orderId, Number((e as { maxPartG?: number }).maxPartG), { pcode: c.pcode, scode: c.scode, pname: c.pname }, rank);
          if (!(e as { tooHeavy?: boolean }).tooHeavy) return await inParts(); // the rate card says so
          splitLater ??= inParts; continue; // the courier found it too heavy: first see whether another courier takes it whole
        }
        const status = (e as { statusCode?: number }).statusCode;
        lastError = sellerSafeMessage((e as Error).message || lastError);
        const lane = laneRefusalOf(e); if (lane) refusals.push({ lane, reason: lastError });
        if (status === 402 || status === 403) return { ok: false, error: lastError, ms: Date.now() - started }; // wallet short / account suspended: no point trying other couriers
        if ((e as { code?: string }).code === 'WAREHOUSE_INACTIVE') return { ok: false, error: lastError, ms: Date.now() - started }; // the same for every courier
        // The outcome with this courier is not known yet (lost answer, or an earlier attempt still being checked): never try another courier for this order now.
        if (['BOOKING_OUTCOME_UNKNOWN', 'BOOKING_UNCONFIRMED', 'BOOKING_IN_PROGRESS', 'BOOKING_IN_REVIEW'].includes(String((e as { code?: string }).code))) return { ok: false, pending: true, error: lastError, ms: Date.now() - started };
        if (lastError === BOOKING_PAUSED) { if (c.agg) pausedAggs.add(c.agg); skippedForBalance = true; continue; } // this aggregator is out of balance: try a courier on another one
        if (status !== 422) throw e;
        if (!said.has(lastError.replace(c.pname, ''))) said.set(lastError.replace(c.pname, ''), lastError.startsWith(c.pname) ? lastError : `${c.pname}: ${lastError}`);
      }
    }
    if (splitLater) return await splitLater();
    if (skippedForBalance && (lastError === 'No serviceable courier for this order' || lastError === BOOKING_PAUSED)) return { ok: false, error: BOOKING_PAUSED, ms: Date.now() - started };
    // Every courier refused for one and the same reason: say it once. Otherwise say the first two, so the seller knows it is not one problem.
    const combined = said.size > 1 ? [...said.values()].slice(0, 2).join(' ') + (said.size > 2 ? ` (+${said.size - 2} more couriers)` : '') : toTry.length > 1 && /^(?!No |This |The )/.test(lastError) ? `None of your ${toTry.length} couriers could take it, for example: ${lastError}` : lastError;
    return { ok: false, error: sellerSafeMessage(combined), ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: sellerSafeMessage((e as Error).message || 'Could not assign a courier'), ms: Date.now() - started };
  } finally {
    await rememberLaneRefusals(refusals); // the refusal is remembered even though nothing was written for the failed attempt
  }
}

// Cancel before pickup: the courier booking is cancelled and the exact wallet debit taken at booking is credited back (once).
export const cancelShipment = async (p: ReturnType<typeof principal>, shipmentId: string, requestId: string) => {
  const t0 = Date.now();
  const outcome = await withSellerTransaction(p.sellerId, async (client) => {
    // Only THIS shipment is locked (FOR UPDATE below): cancels of one seller run side by side. The refund is a credit keyed by an idempotency key, so it
    // needs no wallet-wide lock (a credit can never overspend; bookings still take that lock for their debits).
    const found = await client.query<{ id: string; awb: string; state: string; order_id: string; code: string; provider_shipment_id: string | null; aggregator: string | null }>(`SELECT s.id, s.awb, s.provider_shipment_id, s.state::text, s.order_id, cp.code, cp.aggregator FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id WHERE s.id = $1 AND s.seller_id = $2 FOR UPDATE OF s`, [shipmentId, p.sellerId]);
    const row = found.rows[0];
    if (!row) throw Object.assign(new Error('Shipment not found'), { statusCode: 404 });
    if (row.state === 'cancelled') return { id: row.id, state: 'cancelled', refundedPaise: 0, replay: true };
    if (!['booked', 'pickup_pending', 'pickup_scheduled'].includes(row.state)) throw Object.assign(new Error('Only shipments that have not been picked up can be cancelled'), { statusCode: 409 });
    await courierAdapter(row.aggregator, row.code).cancel(row.provider_shipment_id ?? row.awb);
    await client.query(`UPDATE shipments SET state = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1`, [row.id]);
    await client.query(`UPDATE orders SET state = 'cancelled', updated_at = now() WHERE id = $1`, [row.order_id]);
    await client.query(`INSERT INTO shipment_events (shipment_id, state, occurred_at, description, source) VALUES ($1, 'cancelled', now(), 'Shipment cancelled by seller', 'manual')`, [row.id]);
    const debit = await client.query<{ amount_paise: string; gst_paise: string | null }>(`SELECT COALESCE(SUM(amount_paise), 0)::bigint AS amount_paise, SUM(gst_paise)::bigint AS gst_paise FROM wallet_entries WHERE seller_id = $1 AND reference_type = 'shipment' AND reference_id = $2 AND entry_type = 'debit'`, [p.sellerId, row.id]);
    const refund = Number(debit.rows[0].amount_paise); // the exact debit, GST included when it was charged
    if (refund > 0) await client.query(`INSERT INTO wallet_entries (seller_id, entry_type, amount_paise, gst_paise, reference_type, reference_id, idempotency_key, description) VALUES ($1, 'credit', $2, $6, 'shipment_cancel', $3, $4, $5) ON CONFLICT DO NOTHING`, [p.sellerId, refund, row.id, `shipment-cancel:${row.id}`, `Refund for cancelled shipment ${row.awb}`, debit.rows[0].gst_paise]);
    await audit(client, { sellerId: p.sellerId, actorUserId: p.userId, action: 'shipment.cancelled', targetType: 'shipment', targetId: row.id, requestId, metadata: { awb: row.awb, refundedPaise: refund } });
    return { id: row.id, state: 'cancelled', refundedPaise: refund };
  });
  invalidateMetrics(p.sellerId);
  // The storefront must not keep showing the order as fulfilled, but the cancellation does not wait for it (best effort, logged on failure).
  if (!('replay' in outcome)) void cancelTracking(p.sellerId, shipmentId).catch((e) => console.error('Storefront fulfilment cancel failed', (e as Error).message));
  console.log(JSON.stringify({ evt: 'cancel.done', ms: Date.now() - t0, replay: 'replay' in outcome }));
  return outcome;
};

/** Shipments booked before routing codes were stored (or whose booking answer had none): ask the aggregator once and remember the answer. Best effort, bounded to 6 s. */
/** waitMs > 0: give up after that long (the label page is waiting); 0: take as long as it takes (background, after a booking). */
async function fillRoutingCodes(sellerId: string, shipmentIds: string[], waitMs = 6000): Promise<void> {
  try {
    const missing = await withSellerTransaction(sellerId, async (client) => (await client.query<{ id: string; psid: string; aggregator: string; code: string }>(
      `SELECT s.id, s.provider_shipment_id AS psid, cp.aggregator, cp.code FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id
       WHERE s.seller_id = $1 AND s.id = ANY($2::uuid[]) AND s.routing_code IS NULL AND s.provider_shipment_id IS NOT NULL AND cp.aggregator IS NOT NULL AND s.state <> 'cancelled' LIMIT 50`, [sellerId, shipmentIds])).rows);
    if (!missing.length) return;
    const lookups = Promise.all(missing.map(async (m) => ({ id: m.id, code: await courierAdapter(m.aggregator, m.code).routingCode?.(m.psid).catch(() => null) ?? null })));
    const found = waitMs > 0 ? await Promise.race([lookups, new Promise<{ id: string; code: string | null }[]>((resolve) => setTimeout(() => resolve([]), waitMs))]) : await lookups;
    const hits = found.filter((f) => f.code);
    if (hits.length) await withSellerTransaction(sellerId, async (client) => { for (const h of hits) await client.query('UPDATE shipments SET routing_code = $2 WHERE id = $1 AND seller_id = $3 AND routing_code IS NULL', [h.id, h.code, sellerId]); });
  } catch (e) { console.error('routing code lookup failed', e); }
}

export async function shipmentRoutes(app: FastifyInstance) {
  // Seller shipment register: everything the Track page filters, groups and exports on, in one round trip.
  app.get('/v1/shipments', { preHandler: requireSeller }, async (request) => {
    const p = principal(request);
    // Orders without a courier come 1,000 at a time (failedOffset to page): 5,000 of them in one response is over Vercel's 4.5 MB limit.
    const page = z.object({ failedLimit: z.coerce.number().int().min(1).max(1000).default(1000), failedOffset: z.coerce.number().int().min(0).default(0) }).parse(request.query);
    return withSellerTransaction(p.sellerId, async (client) => ({ items: maskCustomerRows((await client.query(
      `SELECT s.*, o.order_number, o.nexgo_order_id, o.channel, o.payment_mode, o.cod_amount_paise, o.subtotal_paise, o.total_weight_g, o.order_flow, o.created_at AS order_created_at,
              c.full_name AS customer_name, c.phone AS customer_phone, c.city AS customer_city, c.pincode AS customer_pincode,
              cp.name AS courier_name, cs.display_name AS service_name, cs.service_type,
              w.name AS warehouse_name, w.pincode AS warehouse_pincode, w.city AS warehouse_city,
              it.products, it.quantity, it.product_names,
              ev.description AS last_description, ev.location AS last_location, ev.occurred_at AS last_event_at
       FROM shipments s
       JOIN orders o ON o.id=s.order_id JOIN customers c ON c.id=o.customer_id JOIN warehouses w ON w.id=o.warehouse_id
       JOIN courier_providers cp ON cp.id=s.provider_id JOIN courier_services cs ON cs.id=s.service_id
       LEFT JOIN LATERAL (SELECT count(*)::int AS products, COALESCE(sum(quantity),0)::int AS quantity, string_agg(name, ', ' ORDER BY name) AS product_names FROM order_items WHERE order_id=o.id) it ON true
       LEFT JOIN LATERAL (SELECT description, location, occurred_at FROM shipment_events WHERE shipment_id=s.id ORDER BY occurred_at DESC LIMIT 1) ev ON true
       WHERE s.seller_id=$1 ORDER BY s.created_at DESC LIMIT 2000`, [p.sellerId])).rows.map(publicShipment), p, 'shipments.view_customer'),
      // Orders that never got a courier (booking failed, or no courier could be assigned): the "Failed" tab, to fix and re-assign.
      failed: maskCustomerRows((await client.query(
      `SELECT o.id, o.order_number, o.nexgo_order_id, o.channel, o.state AS order_state, o.payment_mode, o.cod_amount_paise, o.subtotal_paise, o.total_weight_g, o.created_at,
              o.package_length_mm, o.package_width_mm, o.package_height_mm,
              c.full_name AS customer_name, c.phone AS customer_phone, c.city AS customer_city, c.pincode AS customer_pincode,
              c.address_line_1 AS customer_address1, c.address_line_2 AS customer_address2, c.landmark AS customer_landmark, c.state AS customer_state, c.email AS customer_email,
              w.name AS warehouse_name, w.pincode AS warehouse_pincode, w.city AS warehouse_city,
              it.quantity, it.product_names,
              ${READY_SQL} AS ready
       FROM orders o JOIN customers c ON c.id=o.customer_id JOIN warehouses w ON w.id=o.warehouse_id
       LEFT JOIN LATERAL (SELECT COALESCE(sum(quantity),0)::int AS quantity, string_agg(name, ', ' ORDER BY name) AS product_names FROM order_items WHERE order_id=o.id) it ON true
       WHERE o.seller_id=$1 AND o.state IN ('new','ready_to_ship','cancelled') AND o.order_flow <> 'reverse' AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.id)
       ORDER BY (o.state = 'cancelled'), o.created_at DESC, o.id LIMIT $2 OFFSET $3`, [p.sellerId, page.failedLimit, page.failedOffset])).rows, p, 'orders.view_customer'),
      // Exact totals, so the page can say "showing the latest N of M" instead of silently hiding the rest.
      totals: (await client.query<{ shipments: string; unassigned: string; ready: string; by_state: Record<string, string> | null; pickup_pending: string }>(
        `SELECT (SELECT count(*) FROM shipments WHERE seller_id=$1) AS shipments,
                (SELECT jsonb_object_agg(g.state, g.n) FROM (SELECT state::text AS state, count(*) AS n FROM shipments WHERE seller_id=$1 GROUP BY state) g) AS by_state,
                (SELECT count(*) FROM shipments WHERE seller_id=$1 AND ${pickupPendingSql()}) AS pickup_pending,
                u.unassigned, u.ready
         FROM (SELECT count(*) AS unassigned, count(*) FILTER (WHERE ${READY_SQL}) AS ready
               FROM orders o JOIN customers c ON c.id=o.customer_id
               WHERE o.seller_id=$1 AND o.state IN ('new','ready_to_ship') AND o.order_flow <> 'reverse' AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.id)) u`, [p.sellerId])).rows[0], }));
  });
  // Bulk AWB tracking: the current status of up to 500 AWBs in one call, in the order they were given. AWBs that are not this seller's come back
  // with found: false (never another seller's data), so a pasted list with typos is easy to spot.
  const TRACK_BULK_MAX = 500;
  app.post('/v1/shipments/track-bulk', { preHandler: requireSeller }, async (request) => {
    const p = principal(request);
    const input = z.object({ awbs: z.array(z.string().max(200)).min(1, 'Add at least one AWB').max(5000) }).parse(request.body);
    const awbs = [...new Set(input.awbs.map((a) => a.trim()).filter(Boolean))];
    if (!awbs.length) throw Object.assign(new Error('Add at least one AWB'), { statusCode: 400 });
    if (awbs.length > TRACK_BULK_MAX) throw Object.assign(new Error(`Track up to ${TRACK_BULK_MAX} AWBs at a time. You sent ${awbs.length}.`), { statusCode: 422 });
    return withSellerTransaction(p.sellerId, async (client) => {
      const rows = maskCustomerRows((await client.query(
        `SELECT s.awb, s.state::text AS state, s.rto_status, s.booked_at, s.delivered_at, s.promised_delivery_at, s.destination_pincode,
                o.order_number, o.nexgo_order_id, o.payment_mode, o.cod_amount_paise, c.full_name AS customer_name, c.phone AS customer_phone, c.city AS customer_city,
                cp.name AS courier_name, cs.display_name AS service_name,
                ev.description AS last_description, ev.location AS last_location, ev.occurred_at AS last_event_at
           FROM shipments s JOIN orders o ON o.id=s.order_id JOIN customers c ON c.id=o.customer_id
           JOIN courier_providers cp ON cp.id=s.provider_id JOIN courier_services cs ON cs.id=s.service_id
           LEFT JOIN LATERAL (SELECT description, location, occurred_at FROM shipment_events WHERE shipment_id=s.id ORDER BY occurred_at DESC LIMIT 1) ev ON true
          WHERE s.seller_id=$1 AND s.awb = ANY($2::text[])`, [p.sellerId, awbs])).rows, p, 'shipments.view_customer');
      const byAwb = new Map(rows.map((r) => [r.awb as string, r]));
      const results = awbs.map((awb) => (byAwb.has(awb) ? { found: true, ...byAwb.get(awb) } : { found: false, awb }));
      return { requested: awbs.length, found: rows.length, notFound: awbs.length - rows.length, duplicatesIgnored: input.awbs.filter((a) => a.trim()).length - awbs.length, results };
    });
  });
  // Everything the printable shipping label and tax invoice need, for up to 100 shipments at once (see /documents/label and /documents/invoice).
  // Assigns the order's invoice number on first use.
  app.get('/v1/shipments/documents', { preHandler: requireSeller }, async (request) => {
    const p = principal(request);
    const { ids } = z.object({ ids: z.string().max(4000) }).parse(request.query);
    const shipmentIds = z.array(uuid).min(1).max(100).parse([...new Set(ids.split(',').map((v) => v.trim()).filter(Boolean))]);
    await fillRoutingCodes(p.sellerId, shipmentIds); // before the transaction: courier calls must not hold the invoice lock
    return withSellerTransaction(p.sellerId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`invoice:${p.sellerId}`]);
      await client.query(`UPDATE orders o SET invoice_seq = n.seq FROM (
          SELECT o2.id, (SELECT COALESCE(max(invoice_seq), 0) FROM orders WHERE seller_id=$1) + row_number() OVER (ORDER BY o2.created_at, o2.id) AS seq
          FROM orders o2 JOIN shipments s ON s.order_id=o2.id WHERE s.id = ANY($2::uuid[]) AND s.seller_id=$1 AND s.state <> 'cancelled' AND o2.invoice_seq IS NULL) n WHERE o.id = n.id`, [p.sellerId, shipmentIds]);
      const rows = await client.query(
        `SELECT s.id, s.awb, s.routing_code, s.state, s.booked_at, s.chargeable_weight_g, cp.name AS courier_name, cs.display_name AS service_name,
                o.order_number, o.nexgo_order_id, o.created_at AS order_date, o.invoice_seq, o.payment_mode, o.cod_amount_paise, o.subtotal_paise, o.total_paise, o.tax_rate_bps, o.tax_paise,
                o.shipping_charges_paise, o.transaction_charges_paise, o.gift_wrap_paise, o.other_charges_paise, o.discount_paise, o.total_weight_g,
                o.package_length_mm, o.package_width_mm, o.package_height_mm,
                c.full_name AS customer_name, c.phone AS customer_phone, c.address_line_1, c.address_line_2, c.landmark, c.city AS customer_city, c.state AS customer_state, c.pincode AS customer_pincode,
                w.name AS warehouse_name, w.contact_name, w.phone AS warehouse_phone, w.email AS warehouse_email, w.address_line_1 AS wh_line_1, w.address_line_2 AS wh_line_2, w.city AS wh_city, w.state AS wh_state, w.pincode AS wh_pincode,
                sl.legal_name AS seller_name, k.gstin AS seller_gstin, k.registered_address AS seller_address,
                (SELECT COALESCE(json_agg(json_build_object('sku', i.sku, 'name', i.name, 'hsn', i.hsn_code, 'quantity', i.quantity, 'unitPricePaise', i.unit_price_paise) ORDER BY i.created_at), '[]'::json) FROM order_items i WHERE i.order_id = o.id) AS items
         FROM shipments s JOIN orders o ON o.id=s.order_id JOIN customers c ON c.id=o.customer_id JOIN warehouses w ON w.id=o.warehouse_id
         JOIN courier_providers cp ON cp.id=s.provider_id JOIN courier_services cs ON cs.id=s.service_id JOIN sellers sl ON sl.id=s.seller_id LEFT JOIN seller_kyc k ON k.seller_id=s.seller_id
         WHERE s.seller_id=$1 AND s.id = ANY($2::uuid[])`, [p.sellerId, shipmentIds]);
      const order = new Map(shipmentIds.map((id, i) => [id, i]));
      return { items: rows.rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)) };
    });
  });
  // Tags: distinct list for filters, and bulk add/remove on selected shipments.
  app.get('/v1/shipments/tags', { preHandler: requireSeller }, async (request) => {
    const p = principal(request);
    return withSellerTransaction(p.sellerId, async (client) => ({ items: (await client.query<{ tag: string }>('SELECT DISTINCT unnest(tags) AS tag FROM shipments WHERE seller_id=$1 ORDER BY 1', [p.sellerId])).rows.map((r) => r.tag) }));
  });
  app.post('/v1/shipments/tags', { preHandler: requireSeller }, async (request) => {
    const p = principal(request);
    const tag = z.string().trim().min(1).max(30).regex(/^[a-zA-Z0-9 _-]+$/, 'Tags can use letters, numbers, spaces, - and _');
    const input = z.object({ shipmentIds: z.array(uuid).min(1).max(500), add: z.array(tag).max(10).default([]), remove: z.array(tag).max(10).default([]) }).parse(request.body);
    const add = input.add.map((t) => t.toLowerCase()); const remove = input.remove.map((t) => t.toLowerCase());
    return withSellerTransaction(p.sellerId, async (client) => {
      const r = await client.query(`UPDATE shipments SET tags = (SELECT COALESCE(array_agg(DISTINCT t ORDER BY t), '{}') FROM unnest(tags || $3::text[]) t WHERE t <> ALL($4::text[])), updated_at=now() WHERE seller_id=$1 AND id = ANY($2::uuid[]) RETURNING id, tags`, [p.sellerId, input.shipmentIds, add, remove]);
      return { updated: r.rowCount, items: r.rows };
    });
  });
  app.get('/v1/shipments/:shipmentId', { preHandler: requireSeller }, async (request) => {
    const p = principal(request); const shipmentId = uuid.parse((request.params as { shipmentId: string }).shipmentId);
    return withSellerTransaction(p.sellerId, async (client) => { const shipment = await client.query('SELECT * FROM shipments WHERE id=$1 AND seller_id=$2', [shipmentId, p.sellerId]); if (!shipment.rows[0]) throw Object.assign(new Error('Shipment not found'), { statusCode: 404 }); const events = await client.query('SELECT state,occurred_at,location,description,\'courier\' AS source FROM shipment_events WHERE shipment_id=$1 ORDER BY occurred_at DESC', [shipmentId]); return { ...publicShipment(shipment.rows[0]), events: events.rows }; });
  });
  app.post('/v1/shipments/book', { preHandler: [requireSeller, requireOnboarded('ship')] }, async (request, reply) => {
    const input = bookingInput.parse(request.body); const p = principal(request); const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 16 || key.length > 200) throw Object.assign(new Error('A 16-200 character Idempotency-Key header is required'), { statusCode: 400 });
    let split: AssignOutcome | null = null;
    const result = await bookDetached(p, request.id, input, key).catch(async (e) => {
      if ((e as { code?: string }).code === 'SPLIT_REQUIRED') { // this courier's rate card ships a parcel this heavy in parts: split the order, book every part with the same courier
        const names = (await withSellerTransaction(p.sellerId, (client) => client.query<{ pname: string }>('SELECT cp.name AS pname FROM courier_providers cp WHERE cp.code=$1', [input.providerCode]))).rows[0];
        split = await bookSplit(p, request.id, input.orderId, Number((e as { maxPartG?: number }).maxPartG), { pcode: input.providerCode, scode: input.serviceCode, pname: names?.pname ?? 'Courier' }, await loadCourierRank(p.sellerId));
        return null;
      }
      const lane = laneRefusalOf(e); if (lane) await rememberLaneRefusals([{ lane, reason: (e as Error).message }]);
      throw e;
    });
    if (!result) {
      const out = split as unknown as AssignOutcome;
      if (!out.ok) throw Object.assign(new Error(out.error ?? 'Could not book the split parcels'), { statusCode: out.awb ? 409 : 422 });
      return reply.code(201).send({ replay: false, split: out.split, shipment: { awb: out.awb } });
    }
    if (!result.replay) await pushTrackingForShipment(p.sellerId, result.shipment.order_id as string, result.shipment.awb as string);
    return reply.code(result.replay ? 200 : 201).send({ ...result, shipment: publicShipment(result.shipment) });
  });
  // Courier allocation by the seller's priority list (Settings > Courier rules: priority 1, 2, 3 ...). For each order the first courier
  // service that is serviceable and bookable wins; unlisted couriers are tried last. Orders nobody can take come back with the reason.
  app.post('/v1/shipments/auto-assign', { preHandler: [requireSeller, requireOnboarded('ship')] }, async (request) => {
    // providerCode (+ optional serviceCode): the seller picked one courier for all these orders; nothing else is tried. Without it, the priority list decides.
    const { orderIds, providerCode, serviceCode } = z.object({ orderIds: z.array(uuid).min(1).max(100), providerCode: z.string().regex(/^[a-z0-9-]{2,64}$/).optional(), serviceCode: z.string().regex(/^[a-z0-9-]{2,64}$/).optional() }).parse(request.body);
    const p = principal(request);
    const rank = await loadCourierRank(p.sellerId);
    const results: { orderId: string; ok: boolean; awb?: string; courier?: string; error?: string }[] = [];
    for (const orderId of orderIds) {
      const { ms: _ms, ...out } = await assignOneOrder(p, request.id, orderId, { providerCode, serviceCode, rank });
      results.push({ orderId, ...out });
    }
    return { results, assigned: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
  });
  app.post('/v1/shipments/:shipmentId/cancel', { preHandler: requireSeller }, async (request) => cancelShipment(principal(request), uuid.parse((request.params as { shipmentId: string }).shipmentId), request.id));
  // Up to 50 at once. Each cancel is its own transaction (a courier refusing one never undoes the others) and they run one after another because the
  // wallet lock serialises them anyway; a 22 s budget keeps it inside the 30 s function limit, and whatever is left is reported so it can be retried.
  app.post('/v1/shipments/bulk-cancel', { preHandler: requireSeller }, async (request) => {
    const p = principal(request); const { shipmentIds } = z.object({ shipmentIds: z.array(uuid).min(1).max(50) }).parse(request.body);
    const ids = [...new Set(shipmentIds)]; const started = Date.now();
    const results: { shipmentId: string; ok: boolean; refundedPaise?: number; error?: string }[] = [];
    for (const shipmentId of ids) {
      if (Date.now() - started > 22_000) { results.push({ shipmentId, ok: false, error: 'Not processed in time. Select it again to retry.' }); continue; }
      try { const r = await cancelShipment(p, shipmentId, request.id); results.push({ shipmentId, ok: true, refundedPaise: r.refundedPaise }); }
      catch (e) { results.push({ shipmentId, ok: false, error: sellerSafeMessage((e as Error).message || 'Could not cancel') }); }
    }
    return { results, cancelled: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, refundedPaise: results.reduce((t, r) => t + (r.refundedPaise ?? 0), 0) };
  });
  // The old server-side "label" was a stub PDF with no address and no barcode: never offered (DOC-001). Labels are printed from /documents/label.
  app.post('/v1/shipments/:shipmentId/label', { preHandler: requireSeller }, async (_request, reply) => reply.code(501).send({ error: 'CARRIER_LABEL_UNAVAILABLE', message: 'Print the label from Track. A courier-issued label file is not available.' }));
  app.get('/v1/shipments/:shipmentId/label', { preHandler: requireSeller }, async (request, reply) => {
    if (!config.STORAGE_ENABLED) return reply.code(501).send(STORAGE_NOT_CONNECTED);
    const p = principal(request); const shipmentId = uuid.parse((request.params as { shipmentId: string }).shipmentId);
    return withSellerTransaction(p.sellerId, async (client) => {
      const doc = await client.query<{ storage_key: string; status: string }>(`SELECT storage_key,status FROM documents WHERE shipment_id=$1 AND seller_id=$2 AND kind='shipping_label' ORDER BY created_at DESC LIMIT 1`, [shipmentId, p.sellerId]);
      if (!doc.rows[0]) throw Object.assign(new Error('Label not found'), { statusCode: 404 });
      if (doc.rows[0].status !== 'ready') return { status: doc.rows[0].status };
      return { status: 'ready', downloadUrl: await storage.presignedGetObject(doc.rows[0].storage_key, 300), expiresInSeconds: 300 };
    });
  });
}
