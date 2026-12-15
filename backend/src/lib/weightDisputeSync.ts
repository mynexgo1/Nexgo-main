import type { PoolClient } from 'pg';
import { inBackground } from '../couriers/aggregatorLimiter.js';
import { db, withTransaction } from '../db/client.js';
import { config } from '../config.js';
import { PLUGINS } from '../couriers/aggregators/index.js';
import type { CourierWeightDispute } from '../couriers/aggregators/types.js';
import { credentialsFor, isConfigured } from '../couriers/credentials.js';
import { calculateRate, gstOn, type RateRow } from './money.js';
import { notify } from './notify.js';
import { sendMail } from './mailer.js';

/**
 * Weight discrepancies raised by the couriers reach NEXGO here. Before this, nothing ever created a weight dispute: the aggregator held the
 * excess from NEXGO's platform wallet while the seller who shipped the parcel saw nothing and paid nothing.
 *
 * Every WEIGHT_DISPUTE_SYNC_MINUTES the worker reads each aggregator's disputes (plugins with `disputes`) and, per courier dispute:
 *  - pending, new      -> an open NEXGO dispute for the shipment's seller, priced on the SELLER's rate card (see sellerExtra), seller notified;
 *  - none (no excess)  -> nothing (an open NEXGO dispute for it is closed as won: the courier dropped the charge);
 *  - won / lost        -> the NEXGO dispute follows the courier's decision; lost debits the seller's extra charge exactly once.
 * Re-running is safe: one row per shipment, the courier's reference is remembered, the debit has a fixed idempotency key.
 */
type Log = { error: (o: unknown, m?: string) => void; info: (m: string) => void };
export type SyncResult = { read: number; created: number; settled: number; unchanged: number; skipped: number; unmatched: string[];
  /** Open courier disputes the SELLER owes nothing for (their rate card has no price for the extra weight): the aggregator holds this from NEXGO's own wallet. */
  courierOnly: { count: number; paise: number } };

type ShipmentRow = { id: string; seller_id: string; provider_id: string; service_id: string; state: string; booked_at: string; chargeable_weight_g: number; shipping_charge_paise: number; snapshot: { zone?: string; price?: { transportPaise?: number; rtoPaise?: number } } | null };

/** The seller's extra charge for the courier's weight, on the seller's own rate card in force when the parcel was booked (the same slab rule
 *  as booking: zone row first, highest slab start the weight reaches). Forward leg always; the return leg too once the parcel went back (RTO).
 *  Falls back to the courier's own excess only when that card has no row for this courier / zone (charge_basis = 'courier_amount'). */
export async function sellerExtra(client: PoolClient | typeof db, s: ShipmentRow, d: CourierWeightDispute): Promise<{ originalPaise: number; extraPaise: number; basis: 'rate_card' | 'courier_amount' }> {
  const returned = s.state === 'rto';
  const zone = s.snapshot?.zone ?? 'national';
  const snap = s.snapshot?.price ?? {};
  const row = (await client.query<RateRow>(
    `SELECT r.base_weight_g, r.base_price_paise, r.additional_weight_g, r.additional_price_paise, r.cod_fee_paise, r.fuel_surcharge_bps, r.cod_percent_bps, r.rto_base_price_paise, r.rto_additional_price_paise
       FROM rate_card_rates r
      WHERE r.rate_card_id = (SELECT c.id FROM rate_cards c WHERE c.seller_id = $1 AND c.state <> 'draft' AND c.effective_from <= $2 ORDER BY c.effective_from DESC, c.created_at DESC, c.id DESC LIMIT 1)
        AND r.service_id = $3 AND r.zone_code IN ($4, 'national') AND r.min_weight_g <= $5
      ORDER BY (r.zone_code = $4) DESC, r.min_weight_g DESC LIMIT 1`,
    [s.seller_id, s.booked_at, s.service_id, zone, d.chargedWeightG])).rows[0];
  const originalPaise = Number.isFinite(Number(snap.transportPaise)) ? Number(snap.transportPaise) : s.shipping_charge_paise;
  if (row && Number.isFinite(Number(snap.transportPaise))) {
    const at = calculateRate(row, d.chargedWeightG, false);
    let extra = at.transportPaise - Number(snap.transportPaise);
    if (returned && Number.isFinite(Number(snap.rtoPaise))) extra += (at.rtoPaise - at.transportPaise) - (Number(snap.rtoPaise) - Number(snap.transportPaise));
    return { originalPaise, extraPaise: Math.max(0, extra), basis: 'rate_card' };
  }
  return { originalPaise, extraPaise: d.courierExtraForwardPaise + (returned ? d.courierExtraRtoPaise : 0), basis: 'courier_amount' };
}

const toDay = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) : 'soon');
const rupees = (p: number) => `₹${(p / 100).toFixed(2)}`;

type Outcome = { kind: 'created' | 'settled' | 'unchanged' | 'skipped' | 'unmatched'; courierOnlyPaise?: number; note?: Parameters<typeof notify>[1] & { sellerId: string } };

/** Applies one courier dispute. Exported for tests. */
export async function applyCourierDispute(aggregator: string, d: CourierWeightDispute): Promise<Outcome> {
  return withTransaction(async (client) => {
    const s = (await client.query<ShipmentRow>(
      `SELECT s.id, s.seller_id, s.provider_id, s.service_id, s.state::text AS state, s.booked_at, s.chargeable_weight_g, s.shipping_charge_paise, s.quote_snapshot AS snapshot
         FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id WHERE s.awb = $1 AND cp.aggregator = $2 LIMIT 1`, [d.awb, aggregator])).rows[0];
    if (!s) return { kind: 'unmatched' };
    const existing = (await client.query<{ id: string; status: string; additional_charge_paise: number; external_ref: string | null }>(
      'SELECT id, status::text AS status, additional_charge_paise, external_ref FROM weight_disputes WHERE shipment_id = $1 FOR UPDATE', [s.id])).rows[0];

    if (!existing) {
      if (d.state === 'none' || d.state === 'won') return { kind: 'skipped' };
      const declared = d.declaredWeightG || s.chargeable_weight_g;
      if (!(d.chargedWeightG > declared)) return { kind: 'skipped' };
      const { originalPaise, extraPaise, basis } = await sellerExtra(client, s, d);
      // Heavier but priced the same on the seller's card (flat price / same slab): the seller still SEES the courier's weight (and can dispute it,
      // which is how NEXGO gets its own money back), but owes nothing; the aggregator's hold stays NEXGO's cost and is reported as such.
      const courierOnlyPaise = extraPaise > 0 || d.state !== 'pending' ? 0 : d.courierExtraForwardPaise + (s.state === 'rto' ? d.courierExtraRtoPaise : 0);
      const inserted = (await client.query<{ id: string }>(
        `INSERT INTO weight_disputes (seller_id, shipment_id, declared_weight_g, billed_weight_g, original_charge_paise, disputed_charge_paise, held_amount_paise,
           raised_at, raised_by_provider, dispute_deadline, status, courier_notes, aggregator, external_ref, courier_status, courier_extra_paise, charge_basis, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, COALESCE($8::timestamptz, now()), $9, COALESCE($10::timestamptz, now() + interval '7 days'), 'open', $11, $12, $13, $14, $15, $16, now())
         ON CONFLICT (shipment_id) DO NOTHING RETURNING id`,
        [s.seller_id, s.id, declared, d.chargedWeightG, originalPaise, originalPaise + extraPaise, extraPaise, d.raisedAt, s.provider_id, d.deadlineAt, d.courierNote,
          aggregator, d.externalId, d.courierStatus, d.courierExtraForwardPaise + d.courierExtraRtoPaise, basis])).rows[0];
      if (!inserted) return { kind: 'unchanged', courierOnlyPaise };
      await client.query(`INSERT INTO weight_dispute_history (dispute_id, from_status, to_status, notes) VALUES ($1, NULL, 'open', $2)`,
        [inserted.id, `Raised by the courier through ${aggregator}: ${d.declaredWeightG} g declared, ${d.chargedWeightG} g charged (${d.courierStatus || 'pending'})`]);
      if (d.state === 'lost') { await settle(client, inserted.id, s.seller_id, 'open', 'lost', extraPaise, d); return { kind: 'settled', courierOnlyPaise, note: settledNote(s.seller_id, inserted.id, 'lost', extraPaise, d.awb) }; }
      const charge = extraPaise > 0 ? `Extra charge ${rupees(extraPaise)} if it stands.` : 'Your rate card has no extra charge for this weight, so nothing is debited from you.';
      return { kind: 'created', courierOnlyPaise, note: { sellerId: s.seller_id, kind: 'weight', title: 'Weight discrepancy raised', body: `The courier weighed AWB ${d.awb} at ${(d.chargedWeightG / 1000).toFixed(2)} kg (you declared ${(declared / 1000).toFixed(2)} kg). ${charge} Accept or dispute it by ${toDay(d.deadlineAt)}.`, screen: 'weight', entityId: inserted.id, dedupeKey: `weight-raised:${inserted.id}` } };
    }

    await client.query('UPDATE weight_disputes SET courier_status = $2, synced_at = now(), aggregator = COALESCE(aggregator, $3), external_ref = COALESCE(external_ref, $4), courier_extra_paise = $5, dispute_deadline = COALESCE($6::timestamptz, dispute_deadline), updated_at = now() WHERE id = $1',
      [existing.id, d.courierStatus, aggregator, d.externalId, d.courierExtraForwardPaise + d.courierExtraRtoPaise, d.deadlineAt]);
    if (!['open', 'disputed'].includes(existing.status)) return { kind: 'unchanged' }; // accepted / withdrawn / already settled: the seller's or admin's decision stands
    const outcome = d.state === 'lost' ? 'lost' : d.state === 'won' || d.state === 'none' ? 'won' : null;
    if (!outcome) return { kind: 'unchanged', courierOnlyPaise: d.state === 'pending' && !(existing.additional_charge_paise > 0) ? d.courierExtraForwardPaise + (s.state === 'rto' ? d.courierExtraRtoPaise : 0) : 0 };
    await settle(client, existing.id, s.seller_id, existing.status, outcome, existing.additional_charge_paise, d);
    return { kind: 'settled', note: settledNote(s.seller_id, existing.id, outcome, existing.additional_charge_paise, d.awb) };
  });
}

async function settle(client: PoolClient, id: string, sellerId: string, from: string, outcome: 'won' | 'lost', extraPaise: number, d: CourierWeightDispute) {
  await client.query(`UPDATE weight_disputes SET status = $2::dispute_status_enum, resolved_at = now(), courier_notes = COALESCE($3, courier_notes), updated_at = now() WHERE id = $1`, [id, outcome, d.courierNote]);
  await client.query(`INSERT INTO weight_dispute_history (dispute_id, from_status, to_status, notes) VALUES ($1, $2::dispute_status_enum, $3::dispute_status_enum, $4)`,
    [id, from, outcome, `Settled by the courier (${d.courierStatus}): ${outcome === 'won' ? 'extra charge dropped' : 'courier weight upheld'}`]);
  if (outcome === 'lost' && extraPaise > 0) await debitOnce(client, sellerId, id, extraPaise, `Weight dispute lost (AWB ${d.awb}): extra freight for ${d.chargedWeightG} g`);
}

/** The one debit of a weight dispute's extra charge (pre-GST amount in, + 18% GST debited). Same key on every path (seller accept, bulk accept, admin "lost", courier "lost"). */
export async function debitOnce(client: PoolClient, sellerId: string, disputeId: string, amountPaise: number, description: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`wallet:${sellerId}`]);
  const gst = gstOn(amountPaise);
  await client.query(
    `INSERT INTO wallet_entries (seller_id, entry_type, amount_paise, gst_paise, reference_type, reference_id, idempotency_key, description)
     VALUES ($1, 'debit', $2, $6, 'weight_dispute', $3, $4, $5) ON CONFLICT (seller_id, idempotency_key) DO NOTHING`,
    [sellerId, amountPaise + gst, disputeId, `weight-dispute-${disputeId}`, description, gst]);
}

const settledNote = (sellerId: string, id: string, outcome: 'won' | 'lost', extraPaise: number, awb: string) => ({
  sellerId, kind: 'weight' as const, screen: 'weight', entityId: id, dedupeKey: `weight-dispute:${id}`,
  title: outcome === 'won' ? 'Weight dispute won' : 'Weight dispute lost',
  body: outcome === 'won' ? `The courier dropped the extra weight charge on AWB ${awb}. Nothing was charged.` : `The courier upheld its weight on AWB ${awb}. ${rupees(extraPaise + gstOn(extraPaise))} (incl. 18% GST) was debited from your wallet.`,
});

/** Reads every aggregator that reports disputes and applies them. Notifications go out after each dispute's transaction commits. */
export async function syncWeightDisputes(log: Log): Promise<SyncResult> {
  const result: SyncResult = { read: 0, created: 0, settled: 0, unchanged: 0, skipped: 0, unmatched: [], courierOnly: { count: 0, paise: 0 } };
  for (const plugin of PLUGINS) {
    if (!plugin.disputes || !isConfigured(plugin.id)) continue;
    const list = await plugin.disputes(credentialsFor(plugin.id));
    result.read += list.length;
    for (const d of list) {
      try {
        const o = await applyCourierDispute(plugin.id, d);
        if (o.kind === 'unmatched') result.unmatched.push(d.awb); else result[o.kind] += 1;
        if (o.courierOnlyPaise) { result.courierOnly.count += 1; result.courierOnly.paise += o.courierOnlyPaise; }
        if (o.note) { const { sellerId, ...note } = o.note; await notify(sellerId, note); }
      } catch (error) { log.error(error, `Weight dispute ${d.externalId} (AWB ${d.awb}) could not be applied`); }
    }
  }
  return result;
}

export function startWeightDisputeSync(log: Log) {
  if (!config.WEIGHT_DISPUTE_SYNC_MINUTES) { log.info('Weight dispute sync is off (WEIGHT_DISPUTE_SYNC_MINUTES=0)'); return () => {}; }
  let running = false;
  const tick = async () => {
    if (running) return; running = true;
    try { const r = await inBackground(() => syncWeightDisputes(log)); // never takes a courier-call slot a booking is waiting for
      if (r.created || r.settled || r.courierOnly.count) log.info(`Weight disputes: ${r.created} new, ${r.settled} settled (${r.read} read, ${r.unmatched.length} not ours)${r.courierOnly.count ? `; ${r.courierOnly.count} cost NEXGO ${(r.courierOnly.paise / 100).toFixed(2)} (sellers owe nothing)` : ''}`); }
    catch (error) { log.error(error, 'Weight dispute sync failed'); }
    finally { running = false; }
  };
  const timer = setInterval(() => { void tick(); }, config.WEIGHT_DISPUTE_SYNC_MINUTES * 60_000);
  const first = setTimeout(() => { void tick(); }, 60_000);
  log.info(`Weight dispute sync every ${config.WEIGHT_DISPUTE_SYNC_MINUTES} min`);
  return () => { clearInterval(timer); clearTimeout(first); };
}

/** A seller pressed "Dispute": NEXGO cannot raise it at the aggregator by API, so the platform admins are e-mailed to raise it there before
 *  the courier's deadline (and later record the outcome, or let the sync pick it up). Best effort, never throws. */
export async function alertAdminsOfSellerDispute(disputeId: string): Promise<void> {
  try {
    const r = (await db.query<{ awb: string; seller: string; aggregator: string | null; external_ref: string | null; deadline: string; declared: number; billed: number; notes: string | null }>(
      `SELECT s.awb, sl.legal_name AS seller, wd.aggregator, wd.external_ref, wd.dispute_deadline AS deadline, wd.declared_weight_g AS declared, wd.billed_weight_g AS billed, wd.seller_notes AS notes
         FROM weight_disputes wd JOIN shipments s ON s.id = wd.shipment_id JOIN sellers sl ON sl.id = wd.seller_id WHERE wd.id = $1`, [disputeId])).rows[0];
    if (!r) return;
    const admins = await db.query<{ email: string }>(`SELECT DISTINCT COALESCE(NULLIF(pa.otp_email::text, ''), u.email::text) AS email FROM platform_admins pa JOIN users u ON u.id = pa.user_id WHERE pa.role IN ('super_admin', 'operations_admin')`);
    const where = r.aggregator ? `${r.aggregator}'s dashboard (dispute ${r.external_ref ?? 'for this AWB'})` : "the courier's dashboard";
    const text = `${r.seller} disputes the courier's weight on AWB ${r.awb}: declared ${r.declared} g, charged ${r.billed} g.\n\nSeller's note: ${r.notes || '(none)'}\n\nRaise the dispute in ${where} before ${toDay(r.deadline)} with the seller's evidence. NEXGO picks up the courier's decision by itself; you can also record it on Admin > Weight disputes.`;
    let sent = false;
    for (const a of admins.rows) sent = (await sendMail(a.email, `ACTION NEEDED: weight dispute on AWB ${r.awb}`, text)) || sent;
    if (sent) await db.query('UPDATE weight_disputes SET admin_alerted_at = now() WHERE id = $1', [disputeId]);
  } catch (e) { console.error('Weight dispute admin alert failed', e instanceof Error ? e.message : String(e)); }
}
