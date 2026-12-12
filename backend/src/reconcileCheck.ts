// READ-ONLY comparison of what each aggregator shows on its own dashboard with what NEXGO shows. Writes nothing anywhere.
// Run on the server:  docker compose exec backend node dist/reconcileCheck.js            (all aggregators)
//                     docker compose exec backend node dist/reconcileCheck.js lorrigo    (one)
// Prints: parcels whose status differs (NEXGO -> aggregator), parcels one side has and the other does not, NDRs the aggregator shows that
// NEXGO has no open case for (and NEXGO answers the aggregator never recorded), weight disputes not in NEXGO, COD remittances.
import { db } from './db/client.js';
import { PLUGINS } from './couriers/aggregators/index.js';
import { credentialsFor, isConfigured, startCredentialRefresh } from './couriers/credentials.js';
import { LorrigoAdapter } from './couriers/lorrigo.js';
import type { NormalizedUpdate } from './couriers/aggregators/types.js';
import { COURIER_ACTION } from './lib/ndrCourier.js';

const only = process.argv[2];
const line = (s = '') => console.log(s);
const sample = (xs: string[], n = 8) => xs.slice(0, n).join(', ') + (xs.length > n ? ` … (+${xs.length - n})` : '');
const theirState = (u: NormalizedUpdate) => (u.current ?? u.events[u.events.length - 1])?.mapped;
const rupees = (n: number) => `Rs ${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

async function main() {
  const stop = startCredentialRefresh({ error: () => {} });
  await new Promise((r) => setTimeout(r, 1500)); // credentials saved in Admin > Integrations are loaded in the background
  for (const plugin of PLUGINS) {
    if (only && plugin.id !== only) continue;
    if (!isConfigured(plugin.id)) { line(`== ${plugin.label}: not configured, skipped`); continue; }
    const creds = credentialsFor(plugin.id);
    line(`\n================ ${plugin.label} ================`);

    // 1. parcel status
    const ours = (await db.query<{ awb: string; state: string; rto_status: string | null; booked_at: string }>(
      `SELECT s.awb, s.state::text AS state, s.rto_status::text AS rto_status, s.booked_at FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id
        WHERE cp.aggregator = $1 AND s.awb IS NOT NULL AND s.booked_at > now() - interval '120 days'`, [plugin.id])).rows;
    const byAwb = new Map(ours.map((r) => [r.awb, r]));
    const counts = ours.reduce<Record<string, number>>((a, r) => ((a[r.state] = (a[r.state] || 0) + 1), a), {});
    line(`NEXGO parcels on ${plugin.label} (last 120 days): ${ours.length}  ${JSON.stringify(counts)}`);
    if (plugin.poll) {
      const updates = await plugin.poll(creds, new Set(byAwb.keys()));
      const seen = new Set<string>(); const diff = new Map<string, string[]>();
      for (const u of updates) {
        const mine = byAwb.get(u.awb); if (!mine || seen.has(u.awb)) continue; seen.add(u.awb);
        const t = theirState(u); if (!t) continue;
        const theirs = t.state + (t.rto ? `/${t.rto}` : ''); const ourKey = mine.state + (mine.state === 'rto' && mine.rto_status ? `/${mine.rto_status}` : '');
        if (theirs !== ourKey && !(t.state === mine.state && !t.rto)) { const k = `NEXGO ${ourKey}  ->  ${plugin.label} ${theirs}${u.courierStatus ? ` (${u.courierStatus.label})` : ''}`; diff.set(k, [...(diff.get(k) ?? []), u.awb]); }
      }
      const missing = ours.filter((r) => !seen.has(r.awb) && !['cancelled'].includes(r.state)).map((r) => r.awb);
      line(`Status differs on ${[...diff.values()].reduce((a, x) => a + x.length, 0)} parcels:`);
      for (const [k, awbs] of [...diff.entries()].sort((a, b) => b[1].length - a[1].length)) line(`  ${String(awbs.length).padStart(4)}  ${k}   e.g. ${sample(awbs, 4)}`);
      line(`NEXGO parcels ${plugin.label} did not return (not found or too old for its list): ${missing.length}${missing.length ? `   e.g. ${sample(missing)}` : ''}`);
    }

    // 2. Lorrigo-only extras: parcels NEXGO does not know, NDR list, remittances, dashboard totals
    if (plugin.id === 'lorrigo') {
      const a = new LorrigoAdapter(creds.apiKey, creds.baseUrl || 'https://app.lorrigo.com/api/v2');
      const all = await a.recentOrders(30);
      const notOurs = all.filter((o) => typeof o.awb === 'string' && o.awb && !byAwb.has(o.awb as string));
      const byStatus = notOurs.reduce<Record<string, number>>((acc, o) => ((acc[String(o.status)] = (acc[String(o.status)] || 0) + 1), acc), {});
      line(`Lorrigo orders read: ${all.length}; with an AWB NEXGO does not have: ${notOurs.length} ${JSON.stringify(byStatus)}${notOurs.length ? `   e.g. ${sample(notOurs.map((o) => String(o.awb)), 5)}` : ''}`);

      const ndr = await a.ndrOrders();
      const ndrAwbs = ndr.map((n) => String(n.awb ?? '')).filter(Boolean);
      const cases = (await db.query<{ awb: string; state: string; courier_sync: string | null; ship_state: string; action: string | null }>(
        `SELECT s.awb, n.state::text AS state, n.courier_sync::text AS courier_sync, s.state::text AS ship_state, n.resolution_action::text AS action FROM ndr_cases n JOIN shipments s ON s.id = n.shipment_id WHERE s.awb = ANY($1::text[])`, [ndrAwbs])).rows;
      const caseBy = new Map(cases.map((c) => [c.awb, c]));
      const live = ndr.filter((n) => !n.delivered_date);
      const noCase = live.filter((n) => byAwb.has(String(n.awb)) && !caseBy.has(String(n.awb))).map((n) => String(n.awb));
      const closedHere = live.filter((n) => caseBy.get(String(n.awb))?.state === 'resolved').map((n) => String(n.awb));
      const answeredNotThere = live.filter((n) => { const c = caseBy.get(String(n.awb)); return !n.action_taken && !!c && ['reattempt_requested', 'rto_requested'].includes(c.state) && !!COURIER_ACTION[c.action ?? ''] && c.courier_sync !== 'manual'; }).map((n) => `${n.awb}(${caseBy.get(String(n.awb))?.courier_sync ?? '-'})`);
      line(`Lorrigo NDR list: ${ndr.length} (${live.length} not delivered, ${ndr.filter((n) => n.action_taken).length} with an action taken on Lorrigo)`);
      line(`  NDR on Lorrigo, NEXGO parcel but NO NDR case in NEXGO: ${noCase.length}${noCase.length ? `   e.g. ${sample(noCase)}` : ''}`);
      line(`  NDR on Lorrigo, NEXGO case already resolved: ${closedHere.length}${closedHere.length ? `   e.g. ${sample(closedHere)}` : ''}`);
      line(`  Seller answered in NEXGO, Lorrigo shows no action (courier sync state in brackets): ${answeredNotThere.length}${answeredNotThere.length ? `   e.g. ${sample(answeredNotThere)}
    -> list / re-send them: node dist/ndrResend.js  (add --apply to send)` : ''}`);

      const rem = await a.remittances();
      const total = rem.reduce((s, r) => s + (Number(r.final_payout_amount ?? r.amount) || 0), 0);
      line(`Lorrigo COD remittances to NEXGO: ${rem.length}, ${rupees(total)}  ${JSON.stringify(rem.reduce<Record<string, number>>((acc, r) => ((acc[String(r.status)] = (acc[String(r.status)] || 0) + 1), acc), {}))}`);
      for (const r of rem.slice(0, 10)) line(`  ${r.code}  ${String(r.remittance_cycle_date)}  ${r.orders_count} orders  ${rupees(Number(r.final_payout_amount ?? r.amount) || 0)}  ${r.status}  due ${String(r.remittance_date ?? '').slice(0, 10)}`);
      const cod = (await db.query<{ n: number; paise: string }>(
        `SELECT count(*)::int AS n, COALESCE(sum(o.cod_amount_paise),0)::bigint AS paise FROM shipments s JOIN orders o ON o.id = s.order_id JOIN courier_providers cp ON cp.id = s.provider_id
          WHERE cp.aggregator = 'lorrigo' AND s.state = 'delivered' AND o.payment_mode = 'cod'`)).rows[0];
      line(`NEXGO delivered COD parcels on Lorrigo: ${cod.n}, ${rupees(Number(cod.paise) / 100)} (compare with the remittances above; NEXGO pays sellers from its own COD cycles)`);
    }

    // 3. weight disputes
    if (plugin.disputes) {
      const ds = await plugin.disputes(creds);
      const pending = ds.filter((d) => d.state === 'pending');
      const have = new Set((await db.query<{ external_ref: string }>('SELECT external_ref FROM weight_disputes WHERE aggregator = $1 AND external_ref IS NOT NULL', [plugin.id])).rows.map((r) => r.external_ref));
      const missing = pending.filter((d) => !have.has(d.externalId));
      line(`Weight disputes on ${plugin.label}: ${ds.length} (${pending.length} pending, ${rupees(pending.reduce((s, d) => s + d.courierExtraForwardPaise + d.courierExtraRtoPaise, 0) / 100)} held); pending ones NOT in NEXGO: ${missing.length}${missing.length ? `   e.g. ${sample(missing.map((d) => d.awb), 5)}  -> run Admin > Weight disputes > Sync from couriers` : ''}`);
    }
  }
  stop();
}

main().then(() => db.end()).then(() => process.exit(0)).catch(async (e) => { console.error('Reconciliation check failed:', e instanceof Error ? e.message : e); await db.end().catch(() => {}); process.exit(1); });
