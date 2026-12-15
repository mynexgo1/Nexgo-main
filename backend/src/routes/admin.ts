import type { FastifyInstance } from 'fastify';
import { db, withTransaction } from '../db/client.js';
import { hashSessionToken } from '../lib/session.js';
import { z } from 'zod';
import argon2 from 'argon2';
import { config } from '../config.js';
import { AGGREGATORS } from '../couriers/registry.js';
import { pluginById } from '../couriers/aggregators/index.js';
import { newSessionToken } from '../lib/session.js';
import { randomInt } from 'node:crypto';
import { sendMail } from '../lib/mailer.js';
import { requirePlatformAdmin, requireCommercialAdmin } from '../lib/adminAuth.js';
import { sessionCookieOptions } from '../lib/cookies.js';
import { auditAdminLogin } from '../lib/adminWriteAudit.js';
import { maskEmail, startAdminOtpChallenge } from '../lib/adminEmailOtp.js';
import { issueCsrfCookie, clearCsrfCookie } from '../lib/csrf.js';

const AGGREGATOR_LABEL = (id: string) => pluginById(id)?.label ?? id;

const courierInput = z.object({
  code: z.string().regex(/^[a-z0-9-]{2,64}$/),
  name: z.string().min(2).max(120),
  integrationState: z.enum(['live', 'maintenance', 'disabled']).default('live'),
  supportsCod: z.boolean().default(false),
  supportsReverse: z.boolean().default(false),
  // The aggregator this courier books through. Each service needs the aggregator's own id for it.
  aggregator: z.enum(AGGREGATORS),
  services: z.array(z.object({
    code: z.string().regex(/^[a-z0-9-]{2,64}$/),
    displayName: z.string().min(2).max(120),
    serviceType: z.enum(['surface', 'express', 'air', 'reverse']),
    externalServiceId: z.string().trim().min(1).max(120).optional(),
  })).min(1).max(20),
}).refine((c) => c.services.every((s) => s.externalServiceId), { message: 'Every service needs the aggregator service id.', path: ['services'] });

const accessInput = z.object({
  serviceId: z.string().uuid(),
  accountMode: z.enum(['platform', 'seller_owned']).default('platform'),
  state: z.enum(['enabled', 'disabled']).default('enabled'),
  codEnabled: z.boolean().default(false),
  autoAssignEligible: z.boolean().default(true),
});

const rateCardInput = z.object({
  name: z.string().min(2).max(120),
  effectiveFrom: z.string().datetime().optional(),
  rates: z.array(z.object({
    serviceId: z.string().uuid(),
    zoneCode: z.string().min(2).max(40).default('national'),
    minWeightG: z.number().int().min(0).default(0),
    overweightMode: z.enum(['step', 'split']).default('step'), // heavier than the base weight: charge extra steps, or ship as parcels of the base weight
    baseWeightG: z.number().int().min(1).default(500),
    basePricePaise: z.number().int().min(0),
    additionalWeightG: z.number().int().min(1).default(500),
    additionalPricePaise: z.number().int().min(0).default(0),
    codFeePaise: z.number().int().min(0).default(0),
    fuelSurchargeBps: z.number().int().min(0).max(10_000).default(0),
    codPercentBps: z.number().int().min(0).max(10_000).default(0),
    rtoBasePricePaise: z.number().int().min(0).nullable().optional(),
    rtoAdditionalPricePaise: z.number().int().min(0).nullable().optional(),
  })).min(1).max(500),
  // The "Assign courier and rates" screen sends the whole card: nothing is carried over from the previous one (so a removed slab really goes).
  replaceAll: z.boolean().default(false),
  // Services the seller may book: assigning rates to a courier also switches it on (with or without COD) for that seller.
  access: z.array(z.object({ serviceId: z.string().uuid(), codEnabled: z.boolean().default(false) })).max(200).default([]),
});
const pincodeRuleInput = z.object({ serviceId: z.string().uuid(), destinationPrefix: z.string().regex(/^\d{1,6}$/), ruleType: z.enum(['allowed', 'blocked']), note: z.string().trim().max(500).optional() });

const adminLoginInput = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(200),
});

export async function adminRoutes(app: FastifyInstance) {
  app.post('/v1/admin/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = adminLoginInput.parse(request.body);
    const account = await db.query<{ user_id: string; password_hash: string; role: string; full_name: string; mfa_required: boolean; totp_enrolled_at: string | null; email_otp_required: boolean; otp_email: string | null }>(
      `SELECT pa.user_id, u.password_hash, pa.role, u.full_name, pa.mfa_required, pa.totp_enrolled_at, pa.email_otp_required, pa.otp_email
       FROM platform_admins pa JOIN users u ON u.id = pa.user_id
       WHERE u.email = $1`, [input.email.toLowerCase()],
    );
    const admin = account.rows[0];
    if (!admin) { await auditAdminLogin(request, 'failed', input.email, null); return reply.code(401).send({ error: 'INVALID_CREDENTIALS' }); }
    if (!(await argon2.verify(admin.password_hash, input.password))) {
      // Not the real password: it may be the temporary one e-mailed by "Forgot password". That one opens no session;
      // it is exchanged (once) for a reset token so the admin sets their own password.
      const temp = await db.query<{ password_hash: string }>('SELECT password_hash FROM admin_temp_passwords WHERE user_id = $1 AND expires_at > now()', [admin.user_id]);
      if (temp.rows[0] && (await argon2.verify(temp.rows[0].password_hash, input.password))) {
        await db.query('DELETE FROM admin_temp_passwords WHERE user_id = $1', [admin.user_id]);
        const resetToken = newSessionToken();
        await db.query(`INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '30 minutes')`, [admin.user_id, hashSessionToken(resetToken)]);
        return { mustChangePassword: true, resetToken };
      }
      await auditAdminLogin(request, 'failed', input.email, admin.user_id);
      return reply.code(401).send({ error: 'INVALID_CREDENTIALS' });
    }
    // EVERY admin sign-in needs the 6-digit code e-mailed to the admin: a correct password never opens a session by itself.
    // The session is opened only by POST /v1/admin/auth/verify-otp (and, for admins with an authenticator app, after that by /v1/admin/auth/mfa).
    // The code goes to this admin's own verification inbox when one is set (so a shared sign-in such as the platform mailbox can still send it to the person), otherwise to the sign-in email.
    const codeEmail = (admin.otp_email || input.email).toLowerCase();
    const challenge = await startAdminOtpChallenge(admin.user_id, codeEmail);
    const hint = config.NODE_ENV === 'development' && challenge.code ? { devCode: challenge.code } : {}; // local development only, never in production
    return reply.code(202).send({ requiresEmailOtp: true, otpToken: challenge.otpToken, sentTo: maskEmail(codeEmail), emailed: challenge.emailed, expiresInSeconds: challenge.expiresInSeconds, ...hint });
  });

  // Registered platform admins only. Always answers 202 so the form never reveals who is an admin.
  app.post('/v1/admin/auth/forgot-password', { config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request, reply) => {
    const { email } = z.object({ email: z.string().email().max(254) }).parse(request.body);
    const admin = (await db.query<{ user_id: string; otp_email: string | null }>('SELECT pa.user_id, pa.otp_email FROM platform_admins pa JOIN users u ON u.id = pa.user_id WHERE u.email = $1', [email.toLowerCase()])).rows[0];
    if (admin) {
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
      const temporary = Array.from({ length: 16 }, () => alphabet[randomInt(alphabet.length)]).join('');
      await db.query(
        `INSERT INTO admin_temp_passwords (user_id, password_hash, expires_at) VALUES ($1,$2, now() + interval '30 minutes')
         ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, expires_at = EXCLUDED.expires_at, created_at = now()`,
        [admin.user_id, await argon2.hash(temporary, { type: argon2.argon2id })]);
      await sendMail(admin.otp_email || email, 'Your NEXGO admin temporary password',
        `Your temporary password: ${temporary}

Sign in at ${config.FRONTEND_ORIGIN}/admin/login with this email and the temporary password. You will be taken straight to a page to set your own password. It expires in 30 minutes and works once. Your current password keeps working until you set a new one.

If you did not ask for this, ignore this email.`);
    }
    return reply.code(202).send({ accepted: true });
  });

  app.post('/v1/admin/auth/logout', { preHandler: requirePlatformAdmin }, async (request, reply) => {
    const token = request.cookies.nx_session;
    if (token) await db.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [hashSessionToken(token)]);
    reply.clearCookie('nx_session', { path: '/' });
    clearCsrfCookie(reply);
    return reply.code(204).send();
  });

  app.get('/v1/admin/me', { preHandler: requirePlatformAdmin }, async (request) => {
    const row = await db.query<{ full_name: string; email: string }>('SELECT full_name, email FROM users WHERE id = $1', [request.adminPrincipal!.userId]);
    return { userId: request.adminPrincipal!.userId, role: request.adminPrincipal!.role, fullName: row.rows[0]?.full_name ?? '', email: row.rows[0]?.email ?? '' };
  });

  // Seller lifecycle (list/detail/state transitions) lives in adminOperations.ts
  // alongside the other cross-tenant queues, so it isn't split across two files.

  app.get('/v1/admin/couriers', { preHandler: requirePlatformAdmin }, async () => {
    const result = await db.query(
      `SELECT cp.id, cp.code, cp.name, cp.integration_state, cp.supports_cod, cp.supports_reverse, cp.aggregator,
              COALESCE(json_agg(json_build_object('id', cs.id, 'code', cs.code, 'name', cs.display_name, 'type', cs.service_type, 'serviceProvider', cs.service_provider, 'externalServiceId', cs.external_service_id))
                FILTER (WHERE cs.id IS NOT NULL), '[]') AS services
       FROM courier_providers cp
       LEFT JOIN courier_services cs ON cs.provider_id = cp.id
       GROUP BY cp.id ORDER BY cp.name`,
    );
    return { items: result.rows };
  });


  app.get('/v1/admin/courier-pincode-rules', { preHandler: requirePlatformAdmin }, async () => {
    const result = await db.query(`SELECT r.*,cp.name AS provider_name,cs.display_name AS service_name FROM courier_pincode_rules r JOIN courier_services cs ON cs.id=r.service_id JOIN courier_providers cp ON cp.id=cs.provider_id ORDER BY cp.name,cs.display_name,r.destination_prefix`);
    return { items: result.rows };
  });
  app.post('/v1/admin/courier-pincode-rules', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request, reply) => {
    const input = pincodeRuleInput.parse(request.body);
    const result = await db.query(`INSERT INTO courier_pincode_rules (service_id,destination_prefix,rule_type,note,created_by) VALUES ($1,$2,$3::pincode_rule_type,$4,$5) RETURNING *`, [input.serviceId, input.destinationPrefix, input.ruleType, input.note ?? null, request.adminPrincipal!.userId]);
    await db.query(`INSERT INTO audit_events (actor_user_id,action,target_type,target_id,request_id,metadata) VALUES ($1,'courier.pincode_rule.created','courier_pincode_rule',$2,$3,$4)`, [request.adminPrincipal!.userId, result.rows[0].id, request.id, JSON.stringify(input)]);
    return reply.code(201).send(result.rows[0]);
  });
  app.delete('/v1/admin/courier-pincode-rules/:ruleId', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request, reply) => {
    const ruleId = z.string().uuid().parse((request.params as { ruleId: string }).ruleId);
    const result = await db.query('DELETE FROM courier_pincode_rules WHERE id=$1 RETURNING id', [ruleId]);
    if (!result.rows[0]) return reply.code(404).send({ error: 'PINCODE_RULE_NOT_FOUND' });
    await db.query(`INSERT INTO audit_events (actor_user_id,action,target_type,target_id,request_id) VALUES ($1,'courier.pincode_rule.deleted','courier_pincode_rule',$2,$3)`, [request.adminPrincipal!.userId, ruleId, request.id]);
    return reply.code(204).send();
  });

  app.post('/v1/admin/couriers', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request) => {
    const input = courierInput.parse(request.body);
    const provider = await db.query<{ id: string }>(
      `INSERT INTO courier_providers (code, name, integration_state, supports_cod, supports_reverse, aggregator)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [input.code, input.name, input.integrationState, input.supportsCod, input.supportsReverse, input.aggregator],
    );
    const providerId = provider.rows[0].id;
    for (const service of input.services) {
      await db.query(
        'INSERT INTO courier_services (provider_id, code, display_name, service_type, service_provider, external_service_id) VALUES ($1, $2, $3, $4, $5, $6)',
        [providerId, service.code, service.displayName, service.serviceType, input.aggregator ? AGGREGATOR_LABEL(input.aggregator) : null, service.externalServiceId ?? null],
      );
    }
    await db.query(
      `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, request_id, metadata)
       VALUES ($1, 'courier.created', 'courier_provider', $2, $3, $4)`,
      [request.adminPrincipal!.userId, providerId, request.id, JSON.stringify({ code: input.code })],
    );
    return { id: providerId };
  });

  // Set (or correct) the aggregator's courier id on an existing service, e.g. when Shiprocket gives the id of "Xpressbees 250gm Surface" (2026-12-07).
  // A service on an aggregator with no id is never offered or booked; setting it here makes it bookable at once, no deploy needed.
  app.patch('/v1/admin/courier-services/:serviceId', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request, reply) => {
    const serviceId = z.string().uuid().parse((request.params as { serviceId: string }).serviceId);
    const { externalServiceId } = z.object({ externalServiceId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,120}$/, 'Enter the courier id exactly as the aggregator gives it.') }).parse(request.body);
    const before = await db.query<{ external_service_id: string | null; aggregator: string | null; display_name: string }>(
      `SELECT cs.external_service_id, cp.aggregator, cs.display_name FROM courier_services cs JOIN courier_providers cp ON cp.id = cs.provider_id WHERE cs.id = $1`, [serviceId]);
    const row = before.rows[0];
    if (!row) return reply.code(404).send({ error: 'SERVICE_NOT_FOUND', message: 'This courier service was not found.' });
    if (!row.aggregator) return reply.code(422).send({ error: 'NO_AGGREGATOR', message: 'This courier does not book through an aggregator, so it has no courier id.' });
    const clash = await db.query<{ display_name: string }>(
      `SELECT cs.display_name FROM courier_services cs JOIN courier_providers cp ON cp.id = cs.provider_id WHERE cp.aggregator = $1 AND cs.external_service_id = $2 AND cs.id <> $3 AND cs.is_active LIMIT 1`,
      [row.aggregator, externalServiceId, serviceId]);
    if (clash.rows[0]) return reply.code(409).send({ error: 'COURIER_ID_IN_USE', message: `Courier id ${externalServiceId} is already used by ${clash.rows[0].display_name}. Check the id with the aggregator.` });
    await db.query('UPDATE courier_services SET external_service_id = $2 WHERE id = $1', [serviceId, externalServiceId]);
    await db.query(
      `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, request_id, metadata)
       VALUES ($1, 'courier.service_id_set', 'courier_service', $2, $3, $4)`,
      [request.adminPrincipal!.userId, serviceId, request.id, JSON.stringify({ service: row.display_name, from: row.external_service_id, to: externalServiceId })]);
    return { id: serviceId, externalServiceId };
  });

  app.put('/v1/admin/sellers/:sellerId/courier-access', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request) => {
    const sellerId = z.string().uuid().parse((request.params as { sellerId: string }).sellerId);
    const input = accessInput.parse(request.body);
    await db.query(
      `INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (seller_id, service_id) DO UPDATE SET account_mode = EXCLUDED.account_mode, state = EXCLUDED.state,
         cod_enabled = EXCLUDED.cod_enabled, auto_assign_eligible = EXCLUDED.auto_assign_eligible, updated_at = now()`,
      [sellerId, input.serviceId, input.accountMode, input.state, input.codEnabled, input.autoAssignEligible],
    );
    await db.query(
      `INSERT INTO audit_events (seller_id, actor_user_id, action, target_type, target_id, request_id, metadata)
       VALUES ($1, $2, 'seller.courier_access.updated', 'courier_service', $3, $4, $5)`,
      [sellerId, request.adminPrincipal!.userId, input.serviceId, request.id, JSON.stringify(input)],
    );
    return { ok: true };
  });

  app.post('/v1/admin/sellers/:sellerId/rate-cards', { preHandler: [requirePlatformAdmin, requireCommercialAdmin] }, async (request) => {
    // 'platform' publishes the courier-cost card (seller_id NULL) that profitability is measured against.
    const rawSellerId = (request.params as { sellerId: string }).sellerId;
    const sellerId = rawSellerId === 'platform' ? null : z.string().uuid().parse(rawSellerId);
    const input = rateCardInput.parse(request.body);
    // One transaction: the card, its rates, the retirement of older cards, courier access and the audit row all commit together or not at all,
    // so a failure halfway can never leave a half-written active card that quotes would then use.
    return withTransaction(async (client) => {
      const card = await client.query<{ id: string }>(
        `INSERT INTO rate_cards (seller_id, name, state, effective_from, created_by)
         VALUES ($1, $2, 'active', COALESCE($3::timestamptz, now()), $4) RETURNING id`,
        [sellerId, input.name, input.effectiveFrom ?? null, request.adminPrincipal!.userId],
      );
      const rateCardId = card.rows[0].id;
      // A commercial edit is a new immutable snapshot. Start from the previous
      // active card so changing one courier never accidentally removes all
      // other seller options from the next quote.
      await client.query(
        `INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise,
          additional_weight_g, additional_price_paise, cod_fee_paise, fuel_surcharge_bps, cod_percent_bps, rto_base_price_paise, rto_additional_price_paise, overweight_mode)
         SELECT $1, r.service_id, r.zone_code, r.min_weight_g, r.base_weight_g, r.base_price_paise,
           r.additional_weight_g, r.additional_price_paise, r.cod_fee_paise, r.fuel_surcharge_bps, r.cod_percent_bps, r.rto_base_price_paise, r.rto_additional_price_paise, r.overweight_mode
         FROM rate_card_rates r
         WHERE NOT $3::boolean AND r.rate_card_id = (SELECT id FROM rate_cards WHERE seller_id IS NOT DISTINCT FROM $2 AND state='active' AND id <> $1 ORDER BY effective_from DESC, created_at DESC LIMIT 1)`,
        [rateCardId, sellerId, input.replaceAll],
      );
      for (const rate of input.rates) {
        await client.query(
          `INSERT INTO rate_card_rates (rate_card_id, service_id, zone_code, min_weight_g, base_weight_g, base_price_paise,
            additional_weight_g, additional_price_paise, cod_fee_paise, fuel_surcharge_bps, cod_percent_bps, rto_base_price_paise, rto_additional_price_paise, overweight_mode)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (rate_card_id, service_id, zone_code, min_weight_g) DO UPDATE SET
            base_weight_g=EXCLUDED.base_weight_g, base_price_paise=EXCLUDED.base_price_paise,
            additional_weight_g=EXCLUDED.additional_weight_g, additional_price_paise=EXCLUDED.additional_price_paise,
            cod_fee_paise=EXCLUDED.cod_fee_paise, fuel_surcharge_bps=EXCLUDED.fuel_surcharge_bps, cod_percent_bps=EXCLUDED.cod_percent_bps,
            rto_base_price_paise=EXCLUDED.rto_base_price_paise, rto_additional_price_paise=EXCLUDED.rto_additional_price_paise, overweight_mode=EXCLUDED.overweight_mode`,
          [rateCardId, rate.serviceId, rate.zoneCode, rate.minWeightG, rate.baseWeightG, rate.basePricePaise,
            rate.additionalWeightG, rate.additionalPricePaise, rate.codFeePaise, rate.fuelSurchargeBps, rate.codPercentBps, rate.rtoBasePricePaise ?? null, rate.rtoAdditionalPricePaise ?? null, rate.overweightMode],
        );
      }
      // The new card supersedes the seller's earlier ones (quotes and booking only read the newest, so old active cards are just clutter).
      // A card dated in the future leaves the current one running until then (its effective_to is set to the new start).
      await client.query(
        `UPDATE rate_cards o SET effective_to = CASE WHEN o.effective_from < n.effective_from THEN n.effective_from ELSE o.effective_to END, state = CASE WHEN n.effective_from <= now() THEN 'retired'::rate_card_state ELSE o.state END, updated_at = now()
         FROM rate_cards n
         WHERE n.id = $1 AND o.id <> n.id AND o.seller_id IS NOT DISTINCT FROM n.seller_id AND o.state = 'active'
           AND o.effective_from <= n.effective_from AND (o.effective_to IS NULL OR o.effective_to > n.effective_from)`,
        [rateCardId],
      );
      // Switch the couriers on for the seller (platform card = no seller, so nothing to switch on).
      if (sellerId) {
        for (const a of input.access) {
          await client.query(
            `INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible)
             VALUES ($1, $2, 'platform', 'enabled', $3, true)
             ON CONFLICT (seller_id, service_id) DO UPDATE SET state='enabled', cod_enabled=EXCLUDED.cod_enabled, updated_at=now()`,
            [sellerId, a.serviceId, a.codEnabled],
          );
        }
        // The editor sends the whole card: a courier left out of it is no longer assigned to this seller.
        if (input.replaceAll) {
          await client.query(`UPDATE seller_courier_access SET state = 'disabled', updated_at = now() WHERE seller_id = $1 AND state = 'enabled' AND NOT (service_id = ANY($2::uuid[]))`,
            [sellerId, input.access.map((a) => a.serviceId)]);
        }
      }
      await client.query(
        `INSERT INTO audit_events (seller_id, actor_user_id, action, target_type, target_id, request_id, metadata)
         VALUES ($1, $2, 'rate_card.published', 'rate_card', $3, $4, $5)`,
        [sellerId, request.adminPrincipal!.userId, rateCardId, request.id, JSON.stringify({ name: input.name, rateCount: input.rates.length })],
      );
      return { id: rateCardId, state: 'active' };
    });
  });
}
