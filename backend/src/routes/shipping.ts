import { QUOTE_MAX_G, grams } from '../shared/orderValues.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { withSellerTransaction } from '../db/client.js';
import { calculateRate, paiseToAmount, volumetricWeightG, type RateRow } from '../lib/money.js';
import { laneZone, ZONE_LABEL } from '../lib/zone.js';
import { orderLane } from '../lib/orderLane.js';
import { deliveryWindow, serviceabilityReason, type PincodeInfo } from '../lib/serviceability.js';
import { requireSeller } from './seller.js';

const pincode = z.string().regex(/^\d{6}$/);
const quoteWeight = z.number().positive().max(QUOTE_MAX_G, 'Use a weight up to 50 kg for a quote.').transform((v) => grams(v, QUOTE_MAX_G));
const quoteInput = z.object({
  destinationPincode: pincode.optional(),
  pickupPincode: pincode.optional(),
  // Ignored when both pincodes are known: the zone is derived from the lane (see lib/zone.ts).
  zoneCode: z.string().min(2).max(40).default('national'),
  orderValue: z.number().min(0).max(10_000_000).default(0),
  weightG: quoteWeight.optional(),
  paymentMode: z.enum(['prepaid', 'cod']).default('prepaid'),
  // Optional parcel dimensions; when present the quote bills max(dead, volumetric).
  lengthMm: z.number().int().min(10).max(5_000).optional(),
  widthMm: z.number().int().min(10).max(5_000).optional(),
  heightMm: z.number().int().min(10).max(5_000).optional(),
  // An existing order: lane, billed weight, payment mode and COD value are read from it exactly as booking reads them (the fields above are ignored).
  orderId: z.string().uuid().optional(),
});
const serviceabilityInput = z.object({ pickupPincode: pincode, deliveryPincode: pincode, weightG: quoteWeight, paymentMode: z.enum(['prepaid', 'cod']).optional(), orderValue: z.number().min(0).max(10_000_000).default(0) });

type OptionRow = {
  lane_zone: string | null; lane_days: number | null; provider_code: string; provider_name: string; supports_cod: boolean; service_code: string; service_name: string; service_type: string;
  typical_delivery_days: number | null; max_delivery_days: number | null; serves_oda: boolean; delivery_tagline: string | null;
  account_mode: 'platform' | 'seller_owned'; cod_enabled: boolean; auto_assign_eligible: boolean;
  base_weight_g: number | null; base_price_paise: number | null; additional_weight_g: number | null; additional_price_paise: number | null; cod_fee_paise: number | null; fuel_surcharge_bps: number | null;
  cod_percent_bps: number | null; rto_base_price_paise: number | null; rto_additional_price_paise: number | null;
  not_mapped?: boolean; blocked: boolean; has_allow: boolean; allow_match: boolean; refused_reason: string | null;
};

export async function pincodeInfo(client: PoolClient, code?: string): Promise<PincodeInfo | null> {
  if (!code) return null;
  return (await client.query<PincodeInfo>('SELECT pincode, city, state, zone, cod_available, is_oda, is_active FROM pincodes WHERE pincode=$1', [code])).rows[0] ?? null;
}

// Every enabled courier service for the seller with its rate row (if any) and the pincode rule flags for one destination.
export async function loadOptions(client: PoolClient, sellerId: string, destination: string, zoneCode: string, chargeableG: number, pickup?: string) {
  const result = await client.query<OptionRow>(
    `SELECT lane.zone AS lane_zone, lane.transit_days AS lane_days, cp.code AS provider_code, cp.name AS provider_name, cp.supports_cod, cs.code AS service_code, cs.display_name AS service_name, cs.service_type,
            cs.typical_delivery_days, cs.max_delivery_days, cs.serves_oda, cs.delivery_tagline, sca.account_mode, sca.cod_enabled, sca.auto_assign_eligible,
            rcr.base_weight_g, rcr.base_price_paise, rcr.additional_weight_g, rcr.additional_price_paise, rcr.cod_fee_paise, rcr.fuel_surcharge_bps, rcr.cod_percent_bps, rcr.rto_base_price_paise, rcr.rto_additional_price_paise,
            (lane.is_serviceable IS FALSE OR EXISTS (SELECT 1 FROM courier_pincode_rules r WHERE r.service_id = cs.id AND r.rule_type = 'blocked' AND $4 LIKE r.destination_prefix || '%') OR EXISTS (SELECT 1 FROM seller_pincode_blocks sb WHERE sb.seller_id = sca.seller_id AND (sb.service_id IS NULL OR sb.service_id = cs.id) AND sb.pincode = $4) OR EXISTS (SELECT 1 FROM platform_pincode_blocks pb WHERE pb.pincode = $4)) AS blocked,
            (SELECT r.reason FROM courier_lane_refusals r WHERE r.service_id = cs.id AND r.destination_pincode = $4 AND r.pickup_pincode = $5 AND r.refused_at > now() - interval '24 hours' AND (r.refused_weight_g IS NULL OR $3 >= r.refused_weight_g)) AS refused_reason,
            (cp.aggregator IS NOT NULL AND cs.external_service_id IS NULL) AS not_mapped,
            EXISTS (SELECT 1 FROM courier_pincode_rules r WHERE r.service_id = cs.id AND r.rule_type = 'allowed') AS has_allow,
            EXISTS (SELECT 1 FROM courier_pincode_rules r WHERE r.service_id = cs.id AND r.rule_type = 'allowed' AND $4 LIKE r.destination_prefix || '%') AS allow_match
     FROM seller_courier_access sca
     JOIN courier_services cs ON cs.id = sca.service_id AND cs.is_active
     JOIN courier_providers cp ON cp.id = cs.provider_id AND cp.integration_state = 'live'
     LEFT JOIN courier_service_lanes lane ON lane.courier_provider_id = cp.id
       AND lane.origin_pincode = $5 AND lane.destination_pincode = $4
       AND (lane.service_type IS NULL OR lane.service_type = cs.service_type)
     LEFT JOIN LATERAL (
       SELECT id FROM rate_cards WHERE seller_id = sca.seller_id AND state = 'active' AND effective_from <= now() AND (effective_to IS NULL OR effective_to > now())
       ORDER BY effective_from DESC LIMIT 1
     ) card ON true
     LEFT JOIN LATERAL (
       SELECT * FROM rate_card_rates r WHERE r.rate_card_id = card.id AND r.service_id = sca.service_id AND r.zone_code IN (COALESCE(lane.zone, $2), 'national') AND r.min_weight_g <= $3
       ORDER BY (r.zone_code = COALESCE(lane.zone, $2)) DESC, r.min_weight_g DESC LIMIT 1
     ) rcr ON true
     WHERE sca.seller_id = $1 AND sca.state = 'enabled'
       -- assigned = priced on the seller's current rate card; access left switched on for a courier the admin removed from the card is not an offer
       AND EXISTS (SELECT 1 FROM rate_card_rates x WHERE x.rate_card_id = card.id AND x.service_id = sca.service_id)
     ORDER BY cp.name, cs.display_name`,
    [sellerId, zoneCode, chargeableG, destination, pickup ?? ''],
  );
  return result.rows;
}

export function describeOption(row: OptionRow, dest: PincodeInfo | null, pickup: PincodeInfo | null, chargeableG: number, cod: boolean, orderValuePaise = 0) {
  const hasRate = row.base_price_paise !== null;
  const reason = (row.not_mapped ? 'Not set up for booking yet. It will be available soon.' : null) ?? serviceabilityReason({ blocked: row.blocked, hasAllow: row.has_allow, allowMatch: row.allow_match, servesOda: row.serves_oda, courierCod: row.cod_enabled && row.supports_cod, hasRate }, dest, cod)
    ?? (row.refused_reason ? 'Not available on this lane right now (the courier network refused it recently)' : null);
  const codAvailable = row.cod_enabled && row.supports_cod && (dest?.cod_available ?? true);
  const pricing = hasRate ? calculateRate(row as unknown as RateRow, chargeableG, cod, orderValuePaise) : null;
  const window = deliveryWindow({ typical: row.typical_delivery_days, max: row.max_delivery_days, laneDays: row.lane_days }, dest, pickup);
  return {
    laneZone: row.lane_zone,
    provider: { code: row.provider_code, name: row.provider_name },
    service: { code: row.service_code, name: row.service_name, type: row.service_type, tagline: row.delivery_tagline },
    accountMode: row.account_mode,
    serviceable: reason === null,
    reason,
    codAvailable,
    // The fee this courier would charge for COD: the priced amount on a COD parcel, otherwise its flat fee (shown as "COD available (₹x)").
    codFee: paiseToAmount(cod ? (pricing?.codFeePaise ?? 0) : (row.cod_fee_paise ?? 0)),
    tat: { minDays: window.minDays, maxDays: window.maxDays, earliest: window.earliest, latest: window.latest },
    currency: 'INR' as const,
    price: pricing ? { transport: paiseToAmount(pricing.transportPaise), fuelSurcharge: paiseToAmount(pricing.fuelSurchargePaise), freight: paiseToAmount(pricing.transportPaise + pricing.fuelSurchargePaise), extraWeight: paiseToAmount(pricing.extraWeightPaise), baseWeightG: row.base_weight_g, additionalWeightG: row.additional_weight_g, codFee: paiseToAmount(pricing.codFeePaise), additionalSlabs: pricing.extraSlabs, total: paiseToAmount(pricing.totalPaise), gst: paiseToAmount(pricing.gstPaise), totalWithGst: paiseToAmount(pricing.totalWithGstPaise), rto: paiseToAmount(pricing.rtoPaise), rtoGst: paiseToAmount(pricing.rtoGstPaise), rtoWithGst: paiseToAmount(pricing.rtoWithGstPaise) } : null,
  };
}

const place = (p: PincodeInfo | null, code: string) => ({ pincode: code, city: p?.city ?? null, state: p?.state ?? null, zone: p?.zone ?? null, known: !!p, codAvailable: p?.cod_available ?? null, outOfDeliveryArea: p?.is_oda ?? null });

// Courier services the seller can book with: enabled, live, mapped and priced on the current rate card.
export async function enabledCouriers(client: PoolClient, sellerId: string) {
  return (await client.query<{ code: string; name: string; service_code: string; display_name: string; account_mode: string; cod_enabled: boolean; auto_assign_eligible: boolean }>(
    `SELECT cp.code, cp.name, cs.code AS service_code, cs.display_name, sca.account_mode,
            sca.cod_enabled, sca.auto_assign_eligible
     FROM seller_courier_access sca
     JOIN courier_services cs ON cs.id = sca.service_id AND cs.is_active
     JOIN courier_providers cp ON cp.id = cs.provider_id AND cp.integration_state = 'live' AND (cp.aggregator IS NULL OR cs.external_service_id IS NOT NULL)
     WHERE sca.seller_id = $1 AND sca.state = 'enabled'
       AND EXISTS (SELECT 1 FROM rate_card_rates x WHERE x.service_id = sca.service_id AND x.rate_card_id = (SELECT id FROM rate_cards WHERE seller_id = $1 AND state = 'active' AND effective_from <= now() AND (effective_to IS NULL OR effective_to > now()) ORDER BY effective_from DESC LIMIT 1))
     ORDER BY cp.name, cs.display_name`, [sellerId])).rows;
}

export async function shippingRoutes(app: FastifyInstance) {
  app.get('/v1/shipping/courier-options', { preHandler: requireSeller }, async (request: FastifyRequest) => {
    const { sellerId } = request.principal!;
    return withSellerTransaction(sellerId, async (client) => {
      return { items: await enabledCouriers(client, sellerId) };
    });
  });

  // Priced, bookable options for one parcel: only couriers that can actually ship it.
  app.post('/v1/shipping/quotes', { preHandler: requireSeller }, async (request: FastifyRequest) => {
    const input = quoteInput.parse(request.body);
    const { sellerId } = request.principal!;
    const volumetricG = input.lengthMm && input.widthMm && input.heightMm ? volumetricWeightG(input.lengthMm, input.widthMm, input.heightMm) : 0;
    return withSellerTransaction(sellerId, async (client) => {
      const order = input.orderId ? await orderLane(client, sellerId, input.orderId) : null;
      if (input.orderId && !order) throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      const destinationPincode = order?.destinationPincode ?? input.destinationPincode;
      const pickupPincode = order?.pickupPincode ?? input.pickupPincode;
      const weightG = order?.weightG ?? input.weightG;
      if (!destinationPincode || !weightG) throw Object.assign(new Error('Enter the delivery pincode and weight.'), { statusCode: 400 });
      const isCod = order?.isCod ?? (input.paymentMode === 'cod');
      const chargeableG = order ? order.weightG : Math.max(weightG, volumetricG);
      const orderValuePaise = order ? order.codValuePaise : Math.round(input.orderValue * 100);
      const [dest, pickup] = await Promise.all([pincodeInfo(client, destinationPincode), pincodeInfo(client, pickupPincode)]);
      const zone = order ? order.zone : pickup && dest ? laneZone(pickup, dest) : input.zoneCode;
      const rows = await loadOptions(client, sellerId, destinationPincode, zone, chargeableG, pickupPincode);
      const options = rows.map((row) => describeOption(row, dest, pickup, chargeableG, isCod, orderValuePaise));
      const quotes = options.filter((o) => o.serviceable && o.price).sort((a, b) => a.price!.total - b.price!.total);
      const fastest = quotes.reduce<typeof quotes[number] | null>((best, q) => (!best || q.tat.minDays < best.tat.minDays || (q.tat.minDays === best.tat.minDays && q.price!.total < best.price!.total) ? q : best), null);
      // When the box size, not the real weight, sets the price, also price each courier at the real weight so the seller sees what a wrong box costs.
      const deadG = order?.deadWeightG ?? weightG;
      const atDead = new Map<string, number>();
      if (chargeableG > deadG) {
        for (const row of await loadOptions(client, sellerId, destinationPincode, zone, deadG, pickupPincode)) {
          const d = describeOption(row, dest, pickup, deadG, isCod, orderValuePaise);
          if (d.serviceable && d.price) atDead.set(`${d.provider.code}:${d.service.code}`, d.price.totalWithGst);
        }
      }
      const tagged = quotes.map((q, i) => ({ ...q, deadWeightTotalWithGst: atDead.get(`${q.provider.code}:${q.service.code}`) ?? null, tags: [...(i === 0 ? ['cheapest'] : []), ...(q === fastest ? ['fastest'] : [])] }));
      return {
        destinationPincode: destinationPincode, destination: place(dest, destinationPincode), pickup: pickupPincode ? place(pickup, pickupPincode) : null,
        zone, zoneLabel: ZONE_LABEL[zone as keyof typeof ZONE_LABEL] ?? zone, gstPercent: 18,
        deadWeightG: order?.deadWeightG ?? weightG, volumetricWeightG: order?.volumetricG ?? volumetricG, chargeableWeightG: chargeableG, paymentMode: isCod ? 'cod' : 'prepaid',
        quotes: tagged, unavailable: options.filter((o) => !o.serviceable).map((o) => ({ provider: o.provider, service: o.service, reason: o.reason })),
      };
    });
  });

  // Coverage view: every enabled courier for a pickup → delivery lane, serviceable or not, with the reason.
  app.post('/v1/shipping/serviceability', { preHandler: requireSeller }, async (request: FastifyRequest) => {
    const input = serviceabilityInput.parse(request.body);
    const { sellerId } = request.principal!;
    return withSellerTransaction(sellerId, async (client) => {
      const [dest, pickup] = await Promise.all([pincodeInfo(client, input.deliveryPincode), pincodeInfo(client, input.pickupPincode)]);
      const zone = laneZone(pickup, dest);
      const rows = await loadOptions(client, sellerId, input.deliveryPincode, zone, input.weightG, input.pickupPincode);
      const items = rows.map((row) => describeOption(row, dest, pickup, input.weightG, input.paymentMode === 'cod', Math.round(input.orderValue * 100)));
      const ok = items.filter((i) => i.serviceable);
      const fastest = ok.length ? ok.reduce((a, b) => (b.tat.minDays < a.tat.minDays ? b : a)) : null;
      return {
        zone, zoneLabel: ZONE_LABEL[zone], pickup: place(pickup, input.pickupPincode), delivery: place(dest, input.deliveryPincode), weightG: input.weightG,
        serviceable: ok.length > 0, items,
        summary: { totalCouriers: items.length, serviceableCount: ok.length, codCount: ok.filter((i) => i.codAvailable).length, fastest: fastest ? { courier: fastest.provider.name, minDays: fastest.tat.minDays, maxDays: fastest.tat.maxDays } : null },
      };
    });
  });
}
