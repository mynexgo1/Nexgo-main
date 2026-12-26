// Seller NDR answers that never reached the courier: answered before the courier-sync tracking existed (2026-11-26), or dropped because the
// old code had moved the parcel off "ndr" at the moment of sending (the answer was cleared with "Not sent") and it later went back to NDR.
// The parcel is still undelivered (state ndr) and the seller's instruction is still the latest one, so it is queued for the courier again.
//
//   docker compose exec backend node dist/ndrResend.js           -> lists them, changes NOTHING
//   docker compose exec backend node dist/ndrResend.js --apply   -> queues them; the worker sends ~20 a minute (Admin NDR / seller NDR show each result)
import { db } from './db/client.js';
import { COURIER_ACTION } from './lib/ndrCourier.js';

const apply = process.argv.includes('--apply');

async function main() {
  const rows = (await db.query<{ id: string; awb: string; seller: string; state: string; resolution_action: string | null; resolution_notes: string | null; aggregator: string; answered: string; error: string | null }>(
    `SELECT n.id, s.awb, sl.legal_name AS seller, n.state::text AS state, n.resolution_action::text AS resolution_action, n.resolution_notes, cp.aggregator, n.updated_at AS answered, n.courier_sync_error AS error
       FROM ndr_cases n JOIN shipments s ON s.id = n.shipment_id JOIN sellers sl ON sl.id = n.seller_id JOIN courier_providers cp ON cp.id = s.provider_id
      WHERE n.state IN ('reattempt_requested', 'rto_requested') AND n.courier_sync IS NULL AND s.state = 'ndr' AND cp.aggregator IS NOT NULL
      ORDER BY n.updated_at`)).rows;
  const sendable = rows.filter((r) => r.resolution_action && COURIER_ACTION[r.resolution_action]);
  const nothingToSend = rows.length - sendable.length; // e.g. "contact the customer": no courier instruction exists for it
  const by = sendable.reduce<Record<string, number>>((a, r) => { const k = `${r.aggregator}: ${COURIER_ACTION[r.resolution_action!]}`; a[k] = (a[k] || 0) + 1; return a; }, {});
  console.log(`Seller NDR answers the courier never received (parcel still undelivered): ${sendable.length}  ${JSON.stringify(by)}`);
  if (nothingToSend) console.log(`(${nothingToSend} more answered with something that has no courier instruction, e.g. "contact the customer": left alone)`);
  for (const r of sendable.slice(0, 40)) console.log(`  ${r.awb.padEnd(18)} ${COURIER_ACTION[r.resolution_action!]!.padEnd(9)} answered ${String(r.answered).slice(0, 16)}  ${r.seller.slice(0, 28)}${r.error ? `   (earlier: ${r.error.slice(0, 60)})` : ''}`);
  if (sendable.length > 40) console.log(`  … and ${sendable.length - 40} more`);
  if (!apply) { console.log('\nNothing changed. Run again with --apply to send these instructions to the courier.'); return; }
  const ids = sendable.map((r) => r.id);
  const q = await db.query(
    `UPDATE ndr_cases n SET courier_sync = 'pending', courier_sync_action = v.action, courier_sync_comment = left(COALESCE(n.resolution_notes, 'Seller requested ' || n.resolution_action::text), 500),
            courier_sync_error = NULL, courier_sync_attempts = 0, courier_sync_next_at = now() - interval '1 minute', courier_synced_at = NULL
       FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::text[]) AS action) v
      WHERE n.id = v.id AND n.courier_sync IS NULL`, [ids, sendable.map((r) => COURIER_ACTION[r.resolution_action!]!)]);
  console.log(`\nQueued ${q.rowCount}. The worker sends about 20 a minute; check progress with:  docker compose exec backend node dist/reconcileCheck.js lorrigo`);
}

main().then(() => db.end()).then(() => process.exit(0)).catch(async (e) => { console.error('NDR resend failed:', e instanceof Error ? e.message : e); await db.end().catch(() => {}); process.exit(1); });
