import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pageOf, pageWithTotal } from '../lib/paging.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { db, withSellerTransaction, withTransaction } from '../db/client.js';
import { requireAccountAdmin, requireFinanceAdmin, requirePlatformAdmin } from '../lib/adminAuth.js';
import { requireSeller } from './seller.js';
import { storage, STORAGE_NOT_CONNECTED } from '../lib/storage.js';
import { config } from '../config.js';
import { bookedDaySql, createInvoice, deleteInvoice, editDraftInvoice, generateMonthlyInvoices, previewInvoice, previousMonth } from '../lib/monthlyInvoices.js';

const periodInput = z.object({ periodStart: z.string().date(), periodEnd: z.string().date() });
// Typed on the manual form in place of Nexgo's own numbers: both or neither.
const typedInput = z.object({ shipmentCount: z.number().int().min(1).max(1_000_000), subtotalPaise: z.number().int().min(1).max(100_000_000_000) });
const editInput = periodInput.extend({ typed: typedInput.optional() });
const generateInput = editInput.extend({ sellerId: z.string().uuid() });
const previewInput = periodInput.extend({ sellerId: z.string().uuid(), invoiceId: z.string().uuid().optional() });
// Only days that are over (India date): a shipment booked later on an invoiced day would never be billed.
function checkPeriod({ periodStart, periodEnd }: z.infer<typeof periodInput>) {
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const problem = periodEnd < periodStart ? 'The end date must be on or after the start date.' : periodEnd >= today ? 'Choose an end date before today (India time), so no shipment of that day is left out of the invoice.' : '';
  if (problem) throw Object.assign(new Error(problem), { statusCode: 400 });
}

// Everything the monthly tax invoice (print page) and its shipment-wise Excel / CSV annexure need.
// Lines: every shipment booked inside the period, cancelled ones included at zero (as in the reference annexure); only non-cancelled ones are billed, the same rule the generator uses.
async function invoiceData(client: PoolClient, sellerId: string, invoiceId: string) {
  const invoice = (await client.query('SELECT id, invoice_number, period_start::text AS period_start, period_end::text AS period_end, subtotal_paise, gst_paise, total_paise, shipment_count, status, issued_at, created_at FROM invoices WHERE id=$1 AND seller_id=$2 AND status<>\'void\'', [invoiceId, sellerId])).rows[0];
  if (!invoice) throw Object.assign(new Error('Invoice not found'), { statusCode: 404 });
  const seller = (await client.query(
    `SELECT sl.legal_name, sl.nexgo_code, k.gstin, k.pan, k.registered_address,
            (SELECT u.phone FROM seller_memberships m JOIN users u ON u.id=m.user_id WHERE m.seller_id=sl.id AND m.role='owner' LIMIT 1) AS phone
       FROM sellers sl LEFT JOIN seller_kyc k ON k.seller_id=sl.id WHERE sl.id=$1`, [sellerId])).rows[0];
  const lines = (await client.query(
    `SELECT s.awb, s.state, s.booked_at, s.chargeable_weight_g, s.shipping_charge_paise, s.quote_snapshot, s.destination_pincode, s.destination_city,
            o.order_number, o.nexgo_order_id, o.payment_mode, o.subtotal_paise AS order_amount_paise, o.cod_amount_paise,
            cp.name AS courier_name, cs.display_name AS service_name,
            cu.pincode AS customer_pincode, cu.city AS customer_city, cu.state AS customer_state,
            w.city AS wh_city, w.state AS wh_state, w.pincode AS wh_pincode,
            (SELECT COALESCE(json_agg(json_build_object('sku', i.sku, 'name', i.name, 'quantity', i.quantity) ORDER BY i.created_at), '[]'::json) FROM order_items i WHERE i.order_id=o.id) AS items
       FROM shipments s JOIN orders o ON o.id=s.order_id JOIN customers cu ON cu.id=o.customer_id JOIN warehouses w ON w.id=o.warehouse_id
       JOIN courier_providers cp ON cp.id=s.provider_id JOIN courier_services cs ON cs.id=s.service_id
      WHERE s.seller_id=$1 AND ${bookedDaySql('s.booked_at')} BETWEEN $2 AND $3 ORDER BY s.booked_at, s.awb LIMIT 20000`, [sellerId, invoice.period_start, invoice.period_end])).rows;
  const company = {
    name: config.COMPANY_NAME, address: config.COMPANY_ADDRESS, email: config.COMPANY_EMAIL, pan: config.COMPANY_PAN, cin: config.COMPANY_CIN, gstin: config.COMPANY_GSTIN, regdOffice: config.COMPANY_REGD_OFFICE,
    bankAccountName: config.COMPANY_BANK_ACCOUNT_NAME, bank: config.COMPANY_BANK_NAME, accountNo: config.COMPANY_BANK_ACCOUNT_NO, ifsc: config.COMPANY_BANK_IFSC, branch: config.COMPANY_BANK_BRANCH,
  };
  return { invoice, seller, company, lines };
}

export async function invoiceRoutes(app: FastifyInstance) {
  app.post('/v1/admin/invoices/generate', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request, reply) => {
    const input = generateInput.parse(request.body);
    checkPeriod(input);
    const invoice = await withTransaction((client) => createInvoice(client, { ...input, actorUserId: request.adminPrincipal!.userId, requestId: request.id }));
    return reply.code(201).send(invoice);
  });

  // The manual form asks this when the client or the dates change.
  app.get('/v1/admin/invoices/preview', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request) => {
    const input = previewInput.parse(request.query);
    checkPeriod(input);
    return withTransaction((client) => previewInvoice(client, input));
  });

  // The monthly run by hand: invoices for every seller that shipped in a month (default: last month). Same as the worker does on the 1st.
  app.post('/v1/admin/invoices/generate-month', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request, reply) => {
    const q = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() }).parse(request.body ?? {});
    if (q.month && q.month > previousMonth().start.slice(0, 7)) return reply.code(400).send({ error: 'Invoices can only be created for a month that has ended.' });
    const period = q.month ? { start: `${q.month}-01`, end: new Date(Date.UTC(Number(q.month.slice(0, 4)), Number(q.month.slice(5, 7)), 0)).toISOString().slice(0, 10) } : previousMonth();
    return generateMonthlyInvoices(period, request.adminPrincipal!.userId, request.id);
  });

  // A draft can still be corrected: new dates (the amount follows). Drafts and issued invoices can be deleted and made again under the same number.
  app.put('/v1/admin/invoices/:invoiceId', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request) => {
    const invoiceId = z.string().uuid().parse((request.params as { invoiceId: string }).invoiceId);
    const input = editInput.parse(request.body);
    checkPeriod(input);
    return withTransaction((client) => editDraftInvoice(client, { ...input, invoiceId, actorUserId: request.adminPrincipal!.userId, requestId: request.id }));
  });

  app.delete('/v1/admin/invoices/:invoiceId', { preHandler: [requirePlatformAdmin, requireAccountAdmin] }, async (request) => {
    const invoiceId = z.string().uuid().parse((request.params as { invoiceId: string }).invoiceId);
    await withTransaction((client) => deleteInvoice(client, { invoiceId, actorUserId: request.adminPrincipal!.userId, requestId: request.id }));
    return { deleted: true };
  });

  app.post('/v1/admin/invoices/:invoiceId/issue', { preHandler: [requirePlatformAdmin, requireFinanceAdmin] }, async (request, reply) => {
    const invoiceId = z.string().uuid().parse((request.params as { invoiceId: string }).invoiceId);
    const outcome = await withTransaction(async (client) => {
      // Row lock held for the whole transaction, so a double-click cannot create two documents and two PDF jobs.
      const current = await client.query<{ status: string; seller_id: string; invoice_number: string }>('SELECT status, seller_id, invoice_number FROM invoices WHERE id = $1 FOR UPDATE', [invoiceId]);
      if (!current.rows[0]) return { error: 'INVOICE_NOT_FOUND', status: 404 } as { error: string; status: number };
      if (current.rows[0].status !== 'draft') return { error: 'INVOICE_NOT_DRAFT', status: 409 } as { error: string; status: number };
      const doc = await client.query<{ id: string }>(
        // An invoice deleted and issued again has the same number, so the same file: its PDF is made again.
        `INSERT INTO documents (seller_id, kind, storage_key, content_type) VALUES ($1,'invoice',$2,'application/pdf')
         ON CONFLICT (storage_key) DO UPDATE SET status='queued', size_bytes=NULL, ready_at=NULL, created_at=now() RETURNING id`,
        [current.rows[0].seller_id, `invoices/${current.rows[0].seller_id}/${current.rows[0].invoice_number.replace(/\//g, '-')}.pdf`],
      );
      const job = await client.query<{ id: string }>(
        `INSERT INTO job_runs (seller_id, job_type, payload) VALUES ($1,'invoice.generate',$2) RETURNING id`,
        [current.rows[0].seller_id, JSON.stringify({ documentId: doc.rows[0].id, invoiceId })],
      );
      const result = await client.query(
        'UPDATE invoices SET status=\'issued\', document_id=$1, issued_by=$2, issued_at=now() WHERE id=$3 RETURNING id, invoice_number, status, document_id',
        [doc.rows[0].id, request.adminPrincipal!.userId, invoiceId],
      );
      await client.query(
        `INSERT INTO audit_events (seller_id, actor_user_id, action, target_type, target_id, request_id, metadata)
         VALUES ($1,$2,'invoice.issued','invoice',$3,$4,$5)`,
        [current.rows[0].seller_id, request.adminPrincipal!.userId, invoiceId, request.id, JSON.stringify({ jobId: job.rows[0].id })],
      );
      return { row: result.rows[0] };
    });
    if (!('row' in outcome)) return reply.code(outcome.status).send({ error: outcome.error });
    return outcome.row;
  });

  app.get('/v1/admin/invoices', { preHandler: requirePlatformAdmin }, async (request) => {
    const q = z.object({ sellerId: z.string().uuid().optional(), status: z.enum(['draft', 'issued', 'void']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(request.query);
    return pageWithTotal((t, v) => db.query(t, v),
      `SELECT i.*, i.period_start::text AS period_start, i.period_end::text AS period_end, s.legal_name AS seller_name FROM invoices i JOIN sellers s ON s.id = i.seller_id
       WHERE ($1::uuid IS NULL OR i.seller_id = $1) AND (i.status = $2 OR ($2::invoice_status IS NULL AND i.status <> 'void'))
       ORDER BY i.created_at DESC, i.id DESC`,
      [q.sellerId ?? null, q.status ?? null], pageOf(request.query),
    );
  });

  // The same invoice the client opens, for the admin to check before issuing it.
  app.get('/v1/admin/invoices/:invoiceId/lines', { preHandler: requirePlatformAdmin }, async (request) => {
    const invoiceId = z.string().uuid().parse((request.params as { invoiceId: string }).invoiceId);
    const owner = (await db.query<{ seller_id: string }>('SELECT seller_id FROM invoices WHERE id=$1', [invoiceId])).rows[0];
    if (!owner) throw Object.assign(new Error('Invoice not found'), { statusCode: 404 });
    return withSellerTransaction(owner.seller_id, (client) => invoiceData(client, owner.seller_id, invoiceId));
  });

  function principal(request: FastifyRequest) {
    if (!request.principal) throw Object.assign(new Error('Authentication required'), { statusCode: 401 });
    return request.principal;
  }

  app.get('/v1/seller/invoices', { preHandler: requireSeller }, async (request) => {
    const p = principal(request);
    return withSellerTransaction(p.sellerId, (client) => pageWithTotal((t, v) => client.query(t, v), 'SELECT id, invoice_number, period_start::text AS period_start, period_end::text AS period_end, subtotal_paise, gst_paise, total_paise, shipment_count, status, issued_at FROM invoices WHERE seller_id=$1 AND status<>\'void\' ORDER BY created_at DESC, id', [p.sellerId], pageOf(request.query, 100, 1000)));
  });

  // One invoice with its shipment lines: the client's own.
  app.get('/v1/seller/invoices/:invoiceId/lines', { preHandler: requireSeller }, async (request) => {
    const p = principal(request);
    const invoiceId = z.string().uuid().parse((request.params as { invoiceId: string }).invoiceId);
    return withSellerTransaction(p.sellerId, (client) => invoiceData(client, p.sellerId, invoiceId));
  });

  app.get('/v1/seller/invoices/:invoiceId/download', { preHandler: requireSeller }, async (request, reply) => {
    if (!config.STORAGE_ENABLED) return reply.code(501).send(STORAGE_NOT_CONNECTED);
    const p = principal(request);
    const invoiceId = z.string().uuid().parse((request.params as { invoiceId: string }).invoiceId);
    return withSellerTransaction(p.sellerId, async (client) => {
      const result = await client.query<{ storage_key: string; status: string }>(
        `SELECT d.storage_key, d.status FROM invoices i JOIN documents d ON d.id = i.document_id WHERE i.id=$1 AND i.seller_id=$2`,
        [invoiceId, p.sellerId],
      );
      const doc = result.rows[0];
      if (!doc) return reply.code(404).send({ error: 'INVOICE_DOCUMENT_NOT_READY' });
      if (doc.status !== 'ready') return { status: doc.status };
      return { status: 'ready', downloadUrl: await storage.presignedGetObject(doc.storage_key, 300), expiresInSeconds: 300 };
    });
  });
}
