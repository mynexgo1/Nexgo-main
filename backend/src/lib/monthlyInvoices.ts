import type { PoolClient } from 'pg';
import { db, withTransaction } from '../db/client.js';
import { GST_BPS } from './money.js';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** The month and Indian financial year (01 Apr - 31 Mar) an invoice is numbered in: DEC and 26-27 for a period starting in December 2026. */
function invoiceSeries(periodStart: string) {
  const [y, m] = periodStart.split('-').map(Number);
  const startYear = m >= 4 ? y : y - 1;
  return { month: MONTHS[m - 1], year: `${String(startYear).slice(-2)}-${String(startYear + 1).slice(-2)}` };
}
/** NX/01/DEC/26-27, the owner's format (2026-12-31); the 100th of a month is NX/100/... GST rule 46 allows at most 16 characters. */
function formatInvoiceNumber(n: number, periodStart: string): string {
  const { month, year } = invoiceSeries(periodStart);
  return `NX/${String(n).padStart(2, '0')}/${month}/${year}`;
}

/** The India date a shipment was booked on: the one rule for which invoice a shipment belongs to (the annexure uses it too). */
export const bookedDaySql = (col = 'booked_at') => `(${col} AT TIME ZONE 'Asia/Kolkata')::date`;

/** What the admin typed instead of Nexgo's own count and freight. GST always follows the freight. */
export type TypedAmounts = { shipmentCount: number; subtotalPaise: number };
const withGst = (subtotalPaise: bigint, shipmentCount: number) => { const gstPaise = (subtotalPaise * BigInt(GST_BPS)) / 10_000n; return { subtotalPaise, shipmentCount, gstPaise, totalPaise: subtotalPaise + gstPaise }; };

/** The number of another invoice of this seller that covers any of these days (`exceptId` = the one being edited). */
async function overlapping(client: PoolClient, sellerId: string, periodStart: string, periodEnd: string, exceptId: string | null) {
  const row = await client.query<{ invoice_number: string }>(`SELECT invoice_number FROM invoices WHERE seller_id=$1 AND status<>'void' AND period_start<=$3::date AND period_end>=$2::date AND ($4::uuid IS NULL OR id<>$4) LIMIT 1`, [sellerId, periodStart, periodEnd, exceptId]);
  return row.rows[0]?.invoice_number ?? null;
}
/** Nexgo's own count and freight: every shipment booked in the period that was not cancelled. */
async function shippedIn(client: PoolClient, sellerId: string, periodStart: string, periodEnd: string) {
  const { subtotal, count } = (await client.query<{ subtotal: string; count: string }>(
    `SELECT COALESCE(SUM(shipping_charge_paise),0)::bigint AS subtotal, count(*)::int AS count
     FROM shipments WHERE seller_id = $1 AND state <> 'cancelled' AND ${bookedDaySql()} BETWEEN $2 AND $3`, [sellerId, periodStart, periodEnd])).rows[0];
  return withGst(BigInt(subtotal), Number(count));
}

/** Locks this seller's invoicing, then adds up a period (or takes the typed amounts). Throws 409 when it overlaps another invoice, 422 when nothing was shipped and nothing typed. */
async function billPeriod(client: PoolClient, sellerId: string, periodStart: string, periodEnd: string, exceptId: string | null = null, typed?: TypedAmounts) {
  // One change per seller at a time, so two concurrent requests cannot both pass the overlap check.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`invoice:${sellerId}`]);
  const other = await overlapping(client, sellerId, periodStart, periodEnd, exceptId);
  if (other) throw Object.assign(new Error(`This period overlaps invoice ${other}. Choose a period that does not overlap an existing invoice.`), { statusCode: 409 });
  if (typed) return withGst(BigInt(typed.subtotalPaise), typed.shipmentCount);
  const bill = await shippedIn(client, sellerId, periodStart, periodEnd);
  if (bill.shipmentCount === 0) throw Object.assign(new Error('No billable shipments in this period'), { statusCode: 422 });
  return bill;
}

/** A deleted invoice of this seller and month: the next one takes its number back (owner's rule, 2026-12-31). The one for the same dates first. */
async function deletedInvoice(client: PoolClient, sellerId: string, periodStart: string, periodEnd: string) {
  return (await client.query<{ id: string; invoice_number: string }>(
    `SELECT id, invoice_number FROM invoices WHERE seller_id=$1 AND status='void' AND date_trunc('month', period_start) = date_trunc('month', $2::date)
      ORDER BY (period_start=$2::date) DESC, (period_end=$3::date) DESC, created_at LIMIT 1`, [sellerId, periodStart, periodEnd])).rows[0];
}
/** One running number per month for all sellers. Deleted invoices keep their row ('void'), so no other seller gets their number. */
async function nextInvoiceNumber(client: PoolClient, periodStart: string) {
  const { month, year } = invoiceSeries(periodStart);
  const last = await client.query<{ n: number }>(`SELECT COALESCE(MAX(split_part(invoice_number, '/', 2)::int), 0) AS n FROM invoices WHERE invoice_number ~ $1`, [`^NX/[0-9]+/${month}/${year}$`]);
  return formatInvoiceNumber(last.rows[0].n + 1, periodStart);
}

/** What the manual form shows before saving: Nexgo's own numbers for the dates, the invoice number it would get, and an invoice already covering them. */
export async function previewInvoice(client: PoolClient, x: { sellerId: string; periodStart: string; periodEnd: string; invoiceId?: string }) {
  const { shipmentCount, subtotalPaise } = await shippedIn(client, x.sellerId, x.periodStart, x.periodEnd);
  const invoiceNumber = x.invoiceId ? null : (await deletedInvoice(client, x.sellerId, x.periodStart, x.periodEnd))?.invoice_number ?? await nextInvoiceNumber(client, x.periodStart);
  return { shipmentCount, subtotalPaise: Number(subtotalPaise), invoiceNumber, overlaps: await overlapping(client, x.sellerId, x.periodStart, x.periodEnd, x.invoiceId ?? null) };
}

/**
 * One seller's invoice for a period: every shipment booked in it (India dates) that was not cancelled, i.e. packets actually used.
 * Ready-to-ship orders have no shipment, so they are never billed. Throws 409 when the period overlaps an invoice, 422 when nothing was shipped.
 */
export async function createInvoice(client: PoolClient, input: { sellerId: string; periodStart: string; periodEnd: string; actorUserId: string | null; requestId: string; typed?: TypedAmounts }) {
  const { subtotalPaise, shipmentCount, gstPaise, totalPaise } = await billPeriod(client, input.sellerId, input.periodStart, input.periodEnd, null, input.typed);
  const amounts = [input.periodStart, input.periodEnd, subtotalPaise.toString(), gstPaise.toString(), totalPaise.toString(), shipmentCount];
  const deleted = await deletedInvoice(client, input.sellerId, input.periodStart, input.periodEnd);
  const reused = !!deleted;
  let result;
  if (deleted) {
    result = await client.query(
      `UPDATE invoices SET period_start=$2, period_end=$3, subtotal_paise=$4, gst_paise=$5, total_paise=$6, shipment_count=$7, status='draft', issued_at=NULL, issued_by=NULL, document_id=NULL, created_at=now()
        WHERE id=$1 RETURNING *`, [deleted.id, ...amounts]);
  } else {
    const { month, year } = invoiceSeries(input.periodStart);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`invoice-number:${month}/${year}`]); // makes allocation serial
    result = await client.query(
      `INSERT INTO invoices (seller_id, period_start, period_end, subtotal_paise, gst_paise, total_paise, shipment_count, invoice_number, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft') RETURNING *`, [input.sellerId, ...amounts, await nextInvoiceNumber(client, input.periodStart)]);
  }
  const invoiceNumber = result.rows[0].invoice_number as string;
  await client.query(
    `INSERT INTO audit_events (seller_id, actor_user_id, action, target_type, target_id, request_id, metadata)
     VALUES ($1,$2,'invoice.generated','invoice',$3,$4,$5)`,
    [input.sellerId, input.actorUserId, result.rows[0].id, input.requestId, JSON.stringify({ invoiceNumber, shipmentCount, reused, typed: !!input.typed, automatic: input.actorUserId === null })],
  );
  return result.rows[0];
}

type InvoiceChange = { invoiceId: string; actorUserId: string; requestId: string };
/** The invoice, row-locked. A deleted one is gone. */
async function lockInvoice(client: PoolClient, invoiceId: string) {
  const row = (await client.query<{ status: string; seller_id: string; invoice_number: string; total_paise: string; ps: string; pe: string }>('SELECT status, seller_id, invoice_number, total_paise, period_start::text AS ps, period_end::text AS pe FROM invoices WHERE id=$1 FOR UPDATE', [invoiceId])).rows[0];
  if (!row || row.status === 'void') throw Object.assign(new Error('Invoice not found. It may have been deleted.'), { statusCode: 404 });
  return row;
}
const auditChange = (client: PoolClient, action: string, sellerId: string, x: InvoiceChange, metadata: object) => client.query(
  `INSERT INTO audit_events (seller_id, actor_user_id, action, target_type, target_id, request_id, metadata) VALUES ($1,$2,$3,'invoice',$4,$5,$6)`,
  [sellerId, x.actorUserId, action, x.invoiceId, x.requestId, JSON.stringify(metadata)]);

/** New dates or typed amounts for a draft: without typed amounts it is added up again. The number stays. */
export async function editDraftInvoice(client: PoolClient, x: InvoiceChange & { periodStart: string; periodEnd: string; typed?: TypedAmounts }) {
  const old = await lockInvoice(client, x.invoiceId);
  if (old.status !== 'draft') throw Object.assign(new Error('This invoice is already issued, so it cannot be edited. Delete it and create it again: it keeps its number.'), { statusCode: 409 });
  // The number names the month, so the dates stay in it.
  if (x.periodStart.slice(0, 7) !== old.ps.slice(0, 7)) throw Object.assign(new Error('The new start date is in another month, but the invoice number has the month in it. Delete this draft and create a new invoice instead.'), { statusCode: 409 });
  const bill = await billPeriod(client, old.seller_id, x.periodStart, x.periodEnd, x.invoiceId, x.typed);
  const row = (await client.query(
    `UPDATE invoices SET period_start=$2, period_end=$3, subtotal_paise=$4, gst_paise=$5, total_paise=$6, shipment_count=$7 WHERE id=$1 RETURNING *`,
    [x.invoiceId, x.periodStart, x.periodEnd, bill.subtotalPaise.toString(), bill.gstPaise.toString(), bill.totalPaise.toString(), bill.shipmentCount])).rows[0];
  await auditChange(client, 'invoice.edited', old.seller_id, x, { invoiceNumber: old.invoice_number, from: [old.ps, old.pe], to: [x.periodStart, x.periodEnd], typed: !!x.typed, totalPaise: bill.totalPaise.toString() });
  return row;
}

/**
 * Deletes a draft or an issued invoice: kept as 'void', so no list or report shows it and its days can be invoiced again.
 * The next invoice for this seller and month takes its number back. One with a credit note stays, or the note would correct nothing.
 */
export async function deleteInvoice(client: PoolClient, x: InvoiceChange) {
  const old = await lockInvoice(client, x.invoiceId);
  const note = (await client.query<{ credit_note_number: string }>('SELECT credit_note_number FROM credit_notes WHERE invoice_id=$1 LIMIT 1', [x.invoiceId])).rows[0];
  if (note) throw Object.assign(new Error(`This invoice has credit note ${note.credit_note_number}, so it cannot be deleted.`), { statusCode: 409 });
  await client.query(`UPDATE invoices SET status='void', document_id=NULL WHERE id=$1`, [x.invoiceId]);
  await auditChange(client, 'invoice.deleted', old.seller_id, x, { invoiceNumber: old.invoice_number, status: old.status, period: [old.ps, old.pe], totalPaise: old.total_paise });
}

/** First and last day of the India-calendar month before `now` (e.g. on 1 Jan 2027: 2026-12-01 .. 2026-12-31). */
export function previousMonth(now = new Date()): { start: string; end: string } {
  const ist = new Date(now.getTime() + 330 * 60_000); // India is UTC+5:30, no daylight saving
  const y = ist.getUTCFullYear(); const m = ist.getUTCMonth(); // current India month, 0-based
  const start = new Date(Date.UTC(y, m - 1, 1)); const end = new Date(Date.UTC(y, m, 0));
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

/**
 * One Draft for the whole month per seller that shipped in it. A seller who already has an invoice in that month, made by hand or
 * automatically, is skipped: only one is generated per client (owner's rule, 2026-12-31).
 */
export async function generateMonthlyInvoices(period = previousMonth(), actorUserId: string | null = null, requestId = 'monthly-invoices') {
  const sellers = (await db.query<{ seller_id: string }>(
    `SELECT DISTINCT s.seller_id FROM shipments s
     WHERE s.state <> 'cancelled' AND ${bookedDaySql('s.booked_at')} BETWEEN $1::date AND $2::date
       AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.seller_id = s.seller_id AND i.status <> 'void' AND i.period_start <= $2::date AND i.period_end >= $1::date)
     ORDER BY s.seller_id`,
    [period.start, period.end])).rows;
  let created = 0; const failed: { sellerId: string; error: string }[] = [];
  for (const { seller_id: sellerId } of sellers) {
    try { await withTransaction((client) => createInvoice(client, { sellerId, periodStart: period.start, periodEnd: period.end, actorUserId, requestId })); created += 1; }
    catch (e) { const code = (e as { statusCode?: number }).statusCode; if (code !== 409 && code !== 422) failed.push({ sellerId, error: (e as Error).message }); }
  }
  return { period, created, failed };
}
