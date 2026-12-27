import { isMetroCity } from './zone.js';
import { normalizeState, STATES } from './indiaStates.js';
import type { PincodeInfo } from './serviceability.js';

// Courier rules (Settings > Courier rules): which rule fits a parcel and the order its couriers are tried in. Pure logic; lib/courierRulePlan.ts reads the database.

export const MAX_RULE_COURIERS = 6;

export const RULE_AREAS = ['pan_india', 'delhi_ncr', 'mumbai', 'bangalore', 'metro', 'tier2'] as const;
/** Where a rule applies: one of the areas, or a state or union territory by its standard name. */
export type RuleZone = (typeof RULE_AREAS)[number] | (typeof STATES)[number];
export type CourierRule = {
  id: string; name: string; weightOp: 'up_to' | 'above' | 'equal'; weightG: number; zone: RuleZone; payment: 'any' | 'cod' | 'prepaid';
  valueOp: 'above' | 'below' | 'equal'; valuePaise: number; couriers: string[]; strategy: 'cost' | 'speed' | 'performance' | 'manual'; priority: 'high' | 'medium' | 'low'; active: boolean;
};

/** One courier company under any spelling ("XpressBees", "Xpressbees"); "Shadowfax" stays different from "Shadowfax Surface". */
export const courierKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The rule zones a delivery address belongs to. The pincode decides where it can; the city covers pincodes missing from the directory. */
export function ruleZones(pincode: string, city: string | null | undefined, directoryZone: PincodeInfo['zone'] | null | undefined, state?: string | null): Set<RuleZone> {
  const c = (city ?? '').toLowerCase();
  const zones = new Set<RuleZone>(['pan_india']);
  if (/^(110|1210|1220|2010|2013)/.test(pincode) || /delhi|noida|gurugram|gurgaon|ghaziabad|faridabad/.test(c)) zones.add('delhi_ncr');
  if (/^400/.test(pincode) || /mumbai/.test(c)) zones.add('mumbai');
  if (/^560/.test(pincode) || /bengaluru|bangalore/.test(c)) zones.add('bangalore');
  if (zones.size > 1 || directoryZone === 'metro' || isMetroCity(c)) zones.add('metro');
  else if (directoryZone === 'tier2') zones.add('tier2');
  const known = STATES.find((s) => s === normalizeState(state ?? '')); // last: a state is not one of the metro areas counted above
  if (known) zones.add(known);
  return zones;
}

export function ruleFits(rule: CourierRule, parcel: { weightG: number; isCod: boolean; orderValuePaise: number }, zones: Set<RuleZone>): boolean {
  if (!rule.active || !zones.has(rule.zone)) return false;
  if (rule.payment !== 'any' && (rule.payment === 'cod') !== parcel.isCod) return false;
  const w = parcel.weightG; const v = parcel.orderValuePaise;
  if (!(rule.weightOp === 'up_to' ? w <= rule.weightG : rule.weightOp === 'above' ? w > rule.weightG : w === rule.weightG)) return false;
  if (rule.valueOp === 'above') return rule.valuePaise === 0 || v > rule.valuePaise;
  return rule.valueOp === 'below' ? v < rule.valuePaise : v === rule.valuePaise;
}

export type Candidate = { providerCode: string; serviceCode: string; courier: string; service: string; total: number; minDays: number; maxDays: number };
/** Share of finished parcels that had an NDR, came back or were lost, by courierKey. Only couriers with enough finished parcels are listed. */
export type FailureRates = Map<string, number>;

/** The rule's couriers in the order its strategy gives. The cheaper service goes first whenever the strategy leaves two equal. */
export function orderByStrategy(rule: Pick<CourierRule, 'strategy' | 'couriers'>, candidates: Candidate[], failures: FailureRates = new Map()): Candidate[] {
  const place = new Map(rule.couriers.map((name, i) => [courierKey(name), i]));
  const byPlace = (a: Candidate, b: Candidate) => place.get(courierKey(a.courier))! - place.get(courierKey(b.courier))!;
  const byCost = (a: Candidate, b: Candidate) => a.total - b.total || byPlace(a, b);
  const failure = (c: Candidate) => failures.get(courierKey(c.courier)) ?? 2; // no record yet: after the couriers that have one
  return candidates.filter((c) => place.has(courierKey(c.courier))).sort((a, b) => {
    if (rule.strategy === 'manual') return byPlace(a, b) || byCost(a, b);
    if (rule.strategy === 'speed') return a.minDays - b.minDays || a.maxDays - b.maxDays || byCost(a, b);
    if (rule.strategy === 'performance') return failure(a) - failure(b) || byCost(a, b);
    return byCost(a, b);
  });
}
