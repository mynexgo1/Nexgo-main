import type { PoolClient } from 'pg';
import type { LaneZone } from './zone.js';
import { courierKey, orderByStrategy, ruleFits, ruleZones, type Candidate, type CourierRule, type FailureRates, type RuleZone } from './courierRules.js';
import { describeOption, loadOptions, pincodeInfo } from '../routes/shipping.js';

// Automatic assignment (assignOneOrder) and "Test Rule" both use planByRules(), so the test shows what a booking would do.

/** Fewer finished parcels than this say nothing about a courier: it is ordered by cost instead. */
export const MIN_FINISHED = 20;

export type Parcel = { weightG: number; isCod: boolean; orderValuePaise: number; codValuePaise: number; laneZone: LaneZone; pickupPincode: string; destinationPincode: string; destinationCity?: string | null; destinationState?: string | null };

type RuleRow = { id: string; name: string; weight_op: CourierRule['weightOp']; weight_g: number; zone: RuleZone; payment: CourierRule['payment']; value_op: CourierRule['valueOp']; value_paise: string; couriers: string[]; strategy: CourierRule['strategy']; priority: CourierRule['priority']; is_active: boolean };
export const ruleOf = (r: RuleRow): CourierRule => ({ id: r.id, name: r.name, weightOp: r.weight_op, weightG: r.weight_g, zone: r.zone, payment: r.payment, valueOp: r.value_op, valuePaise: Number(r.value_paise), couriers: r.couriers, strategy: r.strategy, priority: r.priority, active: r.is_active });

/** The seller's rules in the order they are checked. */
export async function loadRules(client: PoolClient, sellerId: string): Promise<CourierRule[]> {
  const rows = await client.query<RuleRow>(`SELECT * FROM courier_rules WHERE seller_id = $1 ORDER BY array_position(ARRAY['high','medium','low'], priority), created_at, id`, [sellerId]);
  return rows.rows.map(ruleOf);
}

/** The Auto Selection switch: on unless the seller turned it off. Off = the rules are kept but not used. */
export async function autoSelectionOn(client: PoolClient, sellerId: string): Promise<boolean> {
  const row = (await client.query<{ off: boolean }>(`SELECT preferences->'courier-auto-selection'->>'enabled' = 'false' AS off FROM seller_preferences WHERE seller_id = $1`, [sellerId])).rows[0];
  return !row?.off;
}

/** Whether booking has to look at rules at all: one quick check, so a seller without rules pays nothing for the feature. */
export async function rulesInUse(client: PoolClient, sellerId: string): Promise<boolean> {
  return !!(await client.query('SELECT 1 FROM courier_rules WHERE seller_id = $1 AND is_active LIMIT 1', [sellerId])).rowCount && autoSelectionOn(client, sellerId);
}

async function loadFailureRates(client: PoolClient, sellerId: string): Promise<FailureRates> {
  const rows = (await client.query<{ name: string; finished: number; failed: number }>(
    `SELECT cp.name, count(*)::int AS finished,
            count(*) FILTER (WHERE s.state <> 'delivered' OR EXISTS (SELECT 1 FROM ndr_cases n WHERE n.shipment_id = s.id))::int AS failed
     FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id
     WHERE s.seller_id = $1 AND s.state IN ('delivered', 'rto', 'rto_in_transit', 'lost') AND s.created_at > now() - interval '90 days'
     GROUP BY cp.name`, [sellerId])).rows;
  const sums = new Map<string, { finished: number; failed: number }>(); // one company can be on two aggregators
  for (const r of rows) { const s = sums.get(courierKey(r.name)) ?? { finished: 0, failed: 0 }; sums.set(courierKey(r.name), { finished: s.finished + r.finished, failed: s.failed + r.failed }); }
  return new Map([...sums].filter(([, s]) => s.finished >= MIN_FINISHED).map(([key, s]) => [key, s.failed / s.finished]));
}

export type RulePlan = { rule: CourierRule; couriers: Candidate[]; skipped: { courier: string; reason: string }[] };

/** The first rule that fits this parcel and the services to try for it, or null when no rule fits (or the seller has none). */
export async function planByRules(client: PoolClient, sellerId: string, parcel: Parcel): Promise<RulePlan | null> {
  const rules = (await loadRules(client, sellerId)).filter((r) => r.active);
  if (!rules.length) return null;
  const dest = await pincodeInfo(client, parcel.destinationPincode);
  const zones = ruleZones(parcel.destinationPincode, dest?.city ?? parcel.destinationCity, dest?.zone, dest?.state ?? parcel.destinationState);
  const rule = rules.find((r) => ruleFits(r, parcel, zones));
  if (!rule) return null;

  const pickup = await pincodeInfo(client, parcel.pickupPincode);
  const wanted = new Set(rule.couriers.map(courierKey));
  const rows = (await loadOptions(client, sellerId, parcel.destinationPincode, parcel.laneZone, parcel.weightG, parcel.pickupPincode)).filter((r) => wanted.has(courierKey(r.provider_name)));
  const candidates: Candidate[] = []; const reasons = new Map<string, string>();
  for (const row of rows) {
    const option = describeOption(row, dest, pickup, parcel.weightG, parcel.isCod, parcel.codValuePaise);
    const key = courierKey(row.provider_name);
    if (!row.auto_assign_eligible) { if (!reasons.has(key)) reasons.set(key, 'Not enabled for automatic booking'); continue; }
    if (!option.serviceable || !option.price) { reasons.set(key, option.reason ?? 'Not available for this order'); continue; }
    candidates.push({ providerCode: row.provider_code, serviceCode: row.service_code, courier: row.provider_name, service: row.service_name, total: option.price.totalWithGst, minDays: option.tat.minDays, maxDays: option.tat.maxDays });
  }
  const usable = new Set(candidates.map((c) => courierKey(c.courier)));
  const skipped = rule.couriers.filter((name) => !usable.has(courierKey(name))).map((name) => ({ courier: name, reason: reasons.get(courierKey(name)) ?? 'Not enabled for your account' }));
  const failures = rule.strategy === 'performance' ? await loadFailureRates(client, sellerId) : undefined;
  return { rule, couriers: orderByStrategy(rule, candidates, failures), skipped };
}
