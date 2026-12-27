import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { withSellerTransaction } from '../db/client.js';
import { audit } from '../lib/audit.js';
import { courierKey, MAX_RULE_COURIERS, RULE_AREAS, type CourierRule } from '../lib/courierRules.js';
import { autoSelectionOn, loadRules, planByRules, ruleOf } from '../lib/courierRulePlan.js';
import { STATES } from '../lib/indiaStates.js';
import { laneZone } from '../lib/zone.js';
import { enabledCouriers, pincodeInfo } from './shipping.js';
import { requireSeller } from './seller.js';

const MAX_RULES = 50;
const ruleInput = z.object({
  name: z.string().trim().min(1, 'Please enter a rule name.').max(80),
  weightOp: z.enum(['up_to', 'above', 'equal']),
  weightG: z.number().int().min(1, 'Please enter a valid shipment weight.').max(1_000_000),
  zone: z.enum([...RULE_AREAS, ...STATES]),
  payment: z.enum(['any', 'cod', 'prepaid']),
  valueOp: z.enum(['above', 'below', 'equal']),
  valuePaise: z.number().int().min(0, 'Order value cannot be negative.').max(1_000_000_000),
  couriers: z.array(z.string().trim().min(1).max(120)).min(1, 'Please select at least one courier.').max(MAX_RULE_COURIERS, `A rule can have at most ${MAX_RULE_COURIERS} couriers.`),
  strategy: z.enum(['cost', 'speed', 'performance', 'manual']),
  priority: z.enum(['high', 'medium', 'low']),
  active: z.boolean(),
});
const testInput = z.object({
  weightG: z.number().int().min(1).max(1_000_000), destinationPincode: z.string().regex(/^\d{6}$/, 'Enter a 6-digit delivery pincode.'),
  paymentMode: z.enum(['prepaid', 'cod']), orderValuePaise: z.number().int().min(0).max(1_000_000_000),
});
const ruleId = (params: unknown) => z.object({ id: z.string().uuid() }).parse(params).id;
const refuse = (message: string, statusCode = 422) => Object.assign(new Error(message), { statusCode });
const notFound = () => refuse('This rule no longer exists. Refresh the page.', 404);

/** Courier companies the seller can pick, one name each (a company can come from two aggregators). */
async function pickable(client: PoolClient, sellerId: string): Promise<string[]> {
  const names = new Map<string, string>();
  for (const row of await enabledCouriers(client, sellerId)) if (row.auto_assign_eligible && !names.has(courierKey(row.name))) names.set(courierKey(row.name), row.name);
  return [...names.values()];
}

/** Couriers must be enabled for this seller. One already in the rule may stay after the admin switches it off (booking skips it). */
async function checkRule(client: PoolClient, sellerId: string, rule: Omit<CourierRule, 'id'>, before: string[] = []) {
  if (rule.valueOp === 'below' && rule.valuePaise === 0) throw refuse('Enter an order value above ₹0.');
  const keys = rule.couriers.map(courierKey);
  if (new Set(keys).size !== keys.length) throw refuse('The same courier is in this rule twice.');
  const known = new Set([...before, ...(await pickable(client, sellerId))].map(courierKey));
  const unknown = rule.couriers.find((name) => !known.has(courierKey(name)));
  if (unknown) throw refuse(`${unknown} is not enabled for your account.`);
}
const values = (r: Omit<CourierRule, 'id'>) => [r.name, r.weightOp, r.weightG, r.zone, r.payment, r.valueOp, r.valuePaise, r.couriers, r.strategy, r.priority, r.active];

export async function courierRuleRoutes(app: FastifyInstance) {
  // The rules in the order booking checks them, the Auto Selection switch, and the couriers and states a rule can use.
  app.get('/v1/courier-rules', { preHandler: requireSeller }, async (request) => {
    const { sellerId } = request.principal!;
    return withSellerTransaction(sellerId, async (client) => ({
      items: await loadRules(client, sellerId), autoSelection: await autoSelectionOn(client, sellerId), couriers: await pickable(client, sellerId), maxCouriers: MAX_RULE_COURIERS, states: STATES,
    }));
  });

  app.post('/v1/courier-rules', { preHandler: requireSeller }, async (request, reply) => {
    const p = request.principal!; const input = ruleInput.parse(request.body);
    const rule = await withSellerTransaction(p.sellerId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`courier-rules:${p.sellerId}`]); // two tabs cannot pass the limit together
      if ((await client.query<{ n: number }>('SELECT count(*)::int AS n FROM courier_rules WHERE seller_id = $1', [p.sellerId])).rows[0].n >= MAX_RULES) throw refuse(`You can have at most ${MAX_RULES} rules. Delete one you no longer use.`);
      await checkRule(client, p.sellerId, input);
      const row = (await client.query(`INSERT INTO courier_rules (seller_id, updated_by, name, weight_op, weight_g, zone, payment, value_op, value_paise, couriers, strategy, priority, is_active)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`, [p.sellerId, p.userId, ...values(input)])).rows[0];
      await audit(client, { sellerId: p.sellerId, actorUserId: p.userId, action: 'courier_rule.created', targetType: 'courier_rule', targetId: row.id, requestId: request.id, metadata: { name: input.name } });
      return ruleOf(row);
    });
    return reply.code(201).send(rule);
  });

  // Only the fields sent are changed, so the on/off button cannot undo an edit made in another tab.
  app.put('/v1/courier-rules/:id', { preHandler: requireSeller }, async (request) => {
    const p = request.principal!; const id = ruleId(request.params); const input = ruleInput.partial().parse(request.body);
    return withSellerTransaction(p.sellerId, async (client) => {
      const found = (await client.query('SELECT * FROM courier_rules WHERE id = $1 AND seller_id = $2 FOR UPDATE', [id, p.sellerId])).rows[0];
      if (!found) throw notFound();
      const before = ruleOf(found); const next = { ...before, ...input };
      await checkRule(client, p.sellerId, next, before.couriers);
      const row = (await client.query(`UPDATE courier_rules SET updated_by = $3, name = $4, weight_op = $5, weight_g = $6, zone = $7, payment = $8, value_op = $9, value_paise = $10, couriers = $11, strategy = $12, priority = $13, is_active = $14, updated_at = now()
        WHERE id = $1 AND seller_id = $2 RETURNING *`, [id, p.sellerId, p.userId, ...values(next)])).rows[0];
      await audit(client, { sellerId: p.sellerId, actorUserId: p.userId, action: 'courier_rule.updated', targetType: 'courier_rule', targetId: id, requestId: request.id, metadata: { name: next.name, changed: Object.keys(input) } });
      return ruleOf(row);
    });
  });

  app.delete('/v1/courier-rules/:id', { preHandler: requireSeller }, async (request, reply) => {
    const p = request.principal!; const id = ruleId(request.params);
    await withSellerTransaction(p.sellerId, async (client) => {
      const gone = (await client.query<{ name: string }>('DELETE FROM courier_rules WHERE id = $1 AND seller_id = $2 RETURNING name', [id, p.sellerId])).rows[0];
      if (!gone) throw notFound();
      await audit(client, { sellerId: p.sellerId, actorUserId: p.userId, action: 'courier_rule.deleted', targetType: 'courier_rule', targetId: id, requestId: request.id, metadata: { name: gone.name } });
    });
    return reply.code(204).send();
  });

  app.put('/v1/courier-rules/auto-selection', { preHandler: requireSeller }, async (request) => {
    const p = request.principal!; const { enabled } = z.object({ enabled: z.boolean() }).parse(request.body);
    return withSellerTransaction(p.sellerId, async (client) => {
      await client.query(`INSERT INTO seller_preferences (seller_id, preferences, updated_by) VALUES ($1, jsonb_build_object('courier-auto-selection', jsonb_build_object('enabled', $2::boolean)), $3)
        ON CONFLICT (seller_id) DO UPDATE SET preferences = seller_preferences.preferences || EXCLUDED.preferences, updated_by = $3, updated_at = now()`, [p.sellerId, enabled, p.userId]);
      await audit(client, { sellerId: p.sellerId, actorUserId: p.userId, action: 'courier_rule.auto_selection', targetType: 'seller_preferences', targetId: p.sellerId, requestId: request.id, metadata: { enabled } });
      return { autoSelection: enabled };
    });
  });

  // Which rule a parcel would get and the couriers it would try, from the seller's main warehouse. Nothing is booked.
  app.post('/v1/courier-rules/test', { preHandler: requireSeller }, async (request) => {
    const { sellerId } = request.principal!; const input = testInput.parse(request.body);
    return withSellerTransaction(sellerId, async (client) => {
      const from = (await client.query<{ pincode: string; city: string; state: string }>(`SELECT pincode, city, state FROM warehouses WHERE seller_id = $1 AND is_active ORDER BY (warehouse_type = 'primary') DESC, created_at LIMIT 1`, [sellerId])).rows[0];
      if (!from) throw refuse('Add a pickup warehouse first (Settings > Warehouse).');
      const [dest, pickup] = [await pincodeInfo(client, input.destinationPincode), await pincodeInfo(client, from.pincode)];
      const isCod = input.paymentMode === 'cod';
      const plan = await planByRules(client, sellerId, {
        weightG: input.weightG, isCod, orderValuePaise: input.orderValuePaise, codValuePaise: isCod ? input.orderValuePaise : 0,
        laneZone: laneZone(pickup ?? from, dest), pickupPincode: from.pincode, destinationPincode: input.destinationPincode,
      });
      return {
        autoSelection: await autoSelectionOn(client, sellerId), destination: dest ? { city: dest.city, state: dest.state } : null, rule: plan?.rule ?? null, skipped: plan?.skipped ?? [],
        couriers: (plan?.couriers ?? []).map((c) => ({ courier: c.courier, service: c.service, totalWithGst: c.total, minDays: c.minDays, maxDays: c.maxDays })),
      };
    });
  });
}
