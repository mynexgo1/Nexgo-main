import type { PoolClient } from 'pg';
import { db, withTransaction } from '../db/client.js';
import { GST_BPS } from './money.js';

// Indian financial year: 01 Apr - 31 Mar. "26-27" for a period starting in or after April 2026 (the invoice number's series segment).
function financialYearLabel(periodStart: string): string {
  const date = new Date(periodStart);
  const startYear = date.getUTCMonth() >= 3 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
  return `${String(startYear).slice(-2)}-${String(startYear + 1).slice(-2)}`;
}

/** The India date a shipment was booked on: the one rule for which invoice a shipment belongs to (the annexure uses it too). */
export const bookedDaySql = (col = 'booked_at') => `(${col} AT TIME ZONE 'Asia/Kolkata')::date`;

/**
 * One seller's invoice for a period: every shipment booked in it (India dates) that was not cancelled, i.e. packets actually used.
 * Ready-to-ship orders have no shipment, so they are never billed. Throws 409 when the period overlaps an invoice, 422 when nothing was shipped.
 */
export async function createInvoice(client: PoolClient, input: { sellerId: string; periodStart: string; periodEnd: string; actorUserId: string | null; requestId: string }) {
  // One generation per seller at a time, so two concurrent requests cannot both pass the overlap check.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`invoice:${input.sellerId}`]);
  const overlap = await client.query(`SELECT invoice_number FROM invoices WHERE seller_id=$1 AND status<>'void' AND period_start<=$3::date AND period_end>=$2::date LIMIT 1`, [input.sellerId, input.periodStart, input.periodEnd]);
  if (overlap.rows[0]) throw Object.assign(new Error(`This period overlaps invoice ${overlap.rows[0].invoice_number}. Choose a period that does not overlap an existing invoice.`), { statusCode: 409 });
  const charges = await client.query<{ subtotal: string; count: string }>(
    `SELECT COALESCE(SUM(shipping_charge_paise),0)::bigint AS subtotal, count(*)::int AS count
     FROM shipments WHERE seller_id = $1 AND state <> 'cancelled' AND ${bookedDaySql()} BETWEEN $2 AND $3`,
    [input.sellerId, input.periodStart, input.periodEnd],
  );
  const subtotalPaise = BigInt(charges.rows[0].subtotal);
  const shipmentCount = Number(charges.rows[0].count);
  if (shipmentCount === 0) throw Object.assign(new Error('No billable shipments in this period'), { statusCode: 422 });
  const gstPaise = (subtotalPaise * BigInt(GST_BPS)) / 10_000n;
  const totalPaise = subtotalPaise + gstPaise;
  // Invoice numbers are unique across sellers. Serialize allocation in this
  // financial year, retaining each seller's existing sequence as a lower bound.
  const prefix = `NX/${financialYearLabel(input.periodStart)}/`;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [prefix]);
  const seq = await client.query<{ next_number: number }>(
    `INSERT INTO invoice_sequences (seller_id, next_number)
     SELECT $1, COALESCE(MAX(substring(invoice_number FROM '[0-9]+$')::int),0)+1
       FROM invoices WHERE invoice_number LIKE $2
     ON CONFLICT (seller_id) DO UPDATE SET next_number = GREATEST(invoice_sequences.next_number + 1, EXCLUDED.next_number)
     RETURNING next_number`,
    [input.sellerId, prefix + '%'],
  );
  const invoiceNumber = prefix + String(seq.rows[0].next_number).padStart(6, '0');
  const result = await client.query(
    `INSERT INTO invoices (seller_id, invoice_number, period_start, period_end, subtotal_paise, gst_paise, total_paise, shipment_count, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft') RETURNING *`,
    [input.sellerId, invoiceNumber, input.periodStart, input.periodEnd, subtotalPaise.toString(), gstPaise.toString(), totalPaise.toString(), shipmentCount],
  );
  await client.query(
    `INSERT INTO audit_events (seller_id, actor_user_id, action, target_type, target_id, request_id, metadata)
     VALUES ($1,$2,'invoice.generated','invoice',$3,$4,$5)`,
    [input.sellerId, input.actorUserId, result.rows[0].id, input.requestId, JSON.stringify({ invoiceNumber, shipmentCount, automatic: input.actorUserId === null })],
  );
  return result.rows[0];
}

/** First and last day of the India-calendar month before `now` (e.g. on 1 Jan 2027: 2026-12-01 .. 2026-12-31). */
export function previousMonth(now = new Date()): { start: string; end: string } {
  const ist = new Date(now.getTime() + 330 * 60_000); // India is UTC+5:30, no daylight saving
  const y = ist.getUTCFullYear(); const m = ist.getUTCMonth(); // current India month, 0-based
  const start = new Date(Date.UTC(y, m - 1, 1)); const end = new Date(Date.UTC(y, m, 0));
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

/**
 * For each uncovered shipping day, find the nearest invoice on either side.
 * Days in the same gap share one draft. Never alter a previous invoice.
 */
export async function generateMonthlyInvoices(period = previousMonth(), actorUserId: string | null = null, requestId = 'monthly-invoices') {
  const gaps = (await db.query<{ seller_id: string; ps: string; pe: string }>(
    `WITH days AS (
       SELECT DISTINCT s.seller_id, ${bookedDaySql('s.booked_at')} AS booked
       FROM shipments s WHERE s.state <> 'cancelled' AND ${bookedDaySql('s.booked_at')} BETWEEN $1::date AND $2::date
     )
     SELECT DISTINCT d.seller_id,
       COALESCE(MAX(i.period_end + 1) FILTER (WHERE i.period_end < d.booked), $1::date)::text AS ps,
       COALESCE(MIN(i.period_start - 1) FILTER (WHERE i.period_start > d.booked), $2::date)::text AS pe
     FROM days d LEFT JOIN invoices i ON i.seller_id=d.seller_id AND i.status<>'void'
       AND i.period_start <= $2::date AND i.period_end >= $1::date
     GROUP BY d.seller_id, d.booked
     HAVING count(*) FILTER (WHERE d.booked BETWEEN i.period_start AND i.period_end) = 0
     ORDER BY d.seller_id, ps`,
    [period.start, period.end])).rows;
  let created = 0; const failed: { sellerId: string; error: string }[] = [];
  for (const { seller_id: sellerId, ps: periodStart, pe: periodEnd } of gaps) {
    try { await withTransaction((client) => createInvoice(client, { sellerId, periodStart, periodEnd, actorUserId, requestId })); created += 1; }
    catch (e) { const code = (e as { statusCode?: number }).statusCode; if (code !== 409 && code !== 422) failed.push({ sellerId, error: (e as Error).message }); }
  }
  return { period, created, failed };
}
