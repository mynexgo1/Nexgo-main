import { createHash } from 'node:crypto';
import { sellerSafeMessage, BOOKING_PAUSED } from '../lib/sellerSafeError.js';
import { volumetricWeightG } from '../lib/money.js';
import { limiterFor } from './aggregatorLimiterShared.js';
const aggregatorLimiter = limiterFor('lorrigo');
import { isBalanceRefusal, markRefused, markWorking } from '../lib/aggregatorRefusals.js';
import { db } from '../db/client.js';
import type { BookingDetails, CourierAdapter, CourierBookingRequest, CourierBookingResult, NdrCourierAction } from './types.js';

// Lorrigo (app.lorrigo.com/api/v2), Bearer API key. Booking, verified against the live API:
//   POST /pickup-address (once per warehouse)  ->  POST /orders  ->  GET /shipments/:orderId/rates  ->  POST /shipments {order_id, courier_id}
// The rates call is mandatory (POST /shipments answers "Rate information not available" without it) and doubles as the serviceability check:
// only couriers that can serve the lane are listed. orderChannel is an enum on Lorrigo's side ("CUSTOM" is accepted). A repeated orderId is a 409.
// Cancel is POST /shipments/:id/cancel. Tracking arrives by webhook (routes/lorrigoWebhook.ts).
// The success response of POST /shipments could not be observed (the account wallet is empty), so the AWB and shipment id are read from the
// order record (GET /orders/:id -> shipment { id, awb }), which was observed, and only then from the ship response.

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

// Walks a response along candidate paths ("data.order.id") and returns the first non-empty string/number found.
export function firstString(body: unknown, paths: string[]): string | null {
  for (const path of paths) {
    let cur: unknown = body;
    for (const key of path.split('.')) cur = isObj(cur) ? cur[key] : undefined;
    if ((typeof cur === 'string' && cur) || typeof cur === 'number') return String(cur);
  }
  return null;
}
// Last resort for the AWB: any key that is called awb / awb_number / waybill / tracking number, at any depth.
export function findByKey(body: unknown, pattern: RegExp, depth = 0): string | null {
  if (depth > 5 || !body || typeof body !== 'object') return null;
  for (const [k, v] of Object.entries(body as Json)) {
    if (pattern.test(k) && (typeof v === 'string' || typeof v === 'number') && String(v)) return String(v);
    const nested = findByKey(v, pattern, depth + 1); if (nested) return nested;
  }
  return null;
}

const rupees = (paise: number) => Math.round(paise) / 100;
const kg = (grams: number) => String(Math.max(grams, 1) / 1000);
const cm = (mm: number | null) => String(mm ? Math.max(1, Math.round(mm / 10)) : 10); // unknown dimensions fall back to 10 cm so the order can still be created
const tenDigits = (phone: string) => phone.replace(/\D/g, '').slice(-10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Is there another page after this one? `hasMore` alone is not trusted (it answered false on page 1 of 3); the page counters decide, then a full page. */
export function hasNextPage(res: unknown, page: number, count: number, limit: number): boolean {
  if (!isObj(res) || count === 0) return false;
  if (typeof res.totalPages === 'number') return page < res.totalPages;
  if (typeof res.total === 'number') return page * limit < res.total;
  if (res.hasMore === true) return true;
  return count >= limit;
}

export class LorrigoError extends Error {
  // 4xx from Lorrigo (unserviceable pincode, bad data...) is a 422 so auto-assign moves on to the next courier; anything else is a 502.
  readonly expose = true; // the message is safe to show the seller (see the error handler in app.ts)
  // The message a seller can see is scrubbed (no aggregator name); `detail` keeps the original for logs and the admin connection test.
  readonly detail: string;
  constructor(message: string, readonly statusCode: number, readonly upstreamStatus?: number) { super(sellerSafeMessage(message)); this.detail = message; }
}
const invalid = (message: string) => new LorrigoError(message, 422);

// Checked before any Lorrigo call, so bad data never creates a hub or an order there and the seller is told exactly what to fix.
function validate(d: BookingDetails, request: CourierBookingRequest) {
  if (!/^[6-9]\d{9}$/.test(tenDigits(d.consignee.phone))) throw invalid('The customer mobile number is not valid for this courier (10 digits starting 6-9). Correct it in Track > Channel orders.');
  if (!/^\d{6}$/.test(d.consignee.pincode) || d.consignee.pincode === '000000') throw invalid('The customer pincode is missing or not valid. Correct it in Track > Channel orders.');
  if (d.consignee.name.trim().length < 2) throw invalid('The customer name is missing.');
  if (d.consignee.address1.trim().length < 3 || /^address missing$/i.test(d.consignee.address1.trim())) throw invalid('The customer address is missing. Correct it in Track > Channel orders.');
  if (!d.items.length) throw invalid('The order has no products.');
  if (request.paymentMode === 'cod' && !(request.codAmountPaise > 0)) throw invalid('A cash-on-delivery order needs an amount to collect.');
}
function validateWarehouse(w: BookingDetails['warehouse']) {
  if (!/^[6-9]\d{9}$/.test(tenDigits(w.phone))) throw invalid(`The pickup warehouse "${w.name}" needs a 10-digit mobile number (starting 6-9) before it can be used with this courier.`);
  if (!/^\d{6}$/.test(w.pincode)) throw invalid(`The pickup warehouse "${w.name}" needs a valid 6-digit pincode.`);
  if (w.contactName.trim().length < 2) throw invalid(`The pickup warehouse "${w.name}" needs a contact person.`);
}

export class LorrigoAdapter implements CourierAdapter {
  readonly providerCode = 'lorrigo';
  constructor(private readonly apiKey: string, private readonly baseUrl = 'https://app.lorrigo.com/api/v2') {}

  // The API runs as a 30 s serverless function and a booking is up to six calls, so every call is capped and the booking as a whole has a deadline.
  private deadline = 0;
  private async call(method: 'GET' | 'POST', path: string, body?: unknown, attempt = 0): Promise<unknown> {
    // Out of time BEFORE this call is sent: nothing new reached the courier, so this is a plain "try again" (notSent), never an unknown outcome.
    if (this.deadline && Date.now() > this.deadline) throw Object.assign(new LorrigoError('Lorrigo is responding too slowly. Nothing was charged; try again in a moment.', 502), { notSent: true });
    const t0 = Date.now();
    let res: Response; let text: string;
    try {
      // Many bookings run at once: the shared limiter keeps the number of calls in flight within what the aggregator tolerates.
      ({ res, text } = await aggregatorLimiter.run(async () => { const r = await fetch(`${this.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${this.apiKey}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(9_000) }); return { res: r, text: await r.text() }; }));
    } catch { throw new LorrigoError('Lorrigo did not respond in time. Try again.', 502); }
    let json: unknown = null; try { json = text ? JSON.parse(text) : null; } catch { /* an HTML error page from a gateway */ }
    // One line per aggregator call (method, path with ids masked, status, milliseconds): shows which step makes bookings slow.
    console.log(JSON.stringify({ evt: 'aggregator.call', aggregator: 'lorrigo', method, path: path.split('?')[0].replace(/[A-Za-z0-9_-]{16,}/g, ':id'), status: res.status, ms: Date.now() - t0 }));
    if (res.ok) { aggregatorLimiter.ok(); return json; }
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      // The aggregator's own servers are struggling (seen under a 70-order batch): everybody eases off, and a read (safe to repeat) is tried again after a short pause.
      aggregatorLimiter.strained();
      if (method === 'GET' && attempt < 2) { await sleep(400 + Math.floor(Math.random() * 600)); return this.call(method, path, body, attempt + 1); }
    }
    if (res.status === 429) {
      aggregatorLimiter.tooMany((Number(res.headers.get('retry-after')) || 1) * 1000); // every caller pauses together for what the aggregator asked; the retry waits for that pause
      if (attempt < 3) { await sleep(Math.floor(Math.random() * 300)); return this.call(method, path, body, attempt + 1); }
      throw new LorrigoError('Lorrigo is rate limiting requests right now. Try again in a minute.', 502, 429);
    }
    const message = (isObj(json) && (typeof json.message === 'string' ? json.message : typeof json.error === 'string' ? json.error : null)) || `Lorrigo error ${res.status}`;
    if (res.status === 401) throw new LorrigoError('Lorrigo rejected the API key. Please contact support.', 502, 401);
    if (res.status === 403) throw new LorrigoError('The Lorrigo API key does not have permission for this action. Please contact support.', 502, 403);
    throw new LorrigoError(`Lorrigo: ${String(message).slice(0, 300)}`, res.status >= 500 ? 502 : 422, res.status);
  }

  /** The courier services this aggregator offers (GET /couriers -> { couriers: [{ id, name, type, is_active, is_reversed_courier }] }). Inactive and reverse (RVP) services are left out. */
  async listServices(): Promise<{ id: string; name: string; type: string }[]> {
    const body = await this.call('GET', '/couriers');
    const list = Array.isArray(body) ? body : isObj(body) ? [body.couriers, body.data, isObj(body.data) ? body.data.couriers : null].find(Array.isArray) ?? [] : [];
    return (list as unknown[]).filter(isObj)
      .filter((c) => c.is_active !== false && c.is_reversed_courier !== true)
      .map((c) => ({ id: String(c.id ?? ''), name: String(c.name ?? c.displayName ?? '').trim(), type: String(c.type ?? '').toLowerCase() }))
      .filter((c) => c.id && c.name);
  }

  /** Finds our pickup address by name (paging through the list), otherwise creates it. */
  private async findHub(facilityName: string): Promise<string | null> {
    for (let page = 1; page <= 5; page++) {
      const list = await this.call('GET', `/pickup-address?limit=100&page=${page}`);
      const hubs = isObj(list) && Array.isArray(list.hubs) ? list.hubs : [];
      const found = hubs.find((h) => isObj(h) && (h.name === facilityName || h.facilityName === facilityName) && h.is_active !== false);
      const id = found ? firstString(found, ['id']) : null; if (id) return id;
      if (!(isObj(list) && list.hasNextPage === true)) return null;
    }
    return null;
  }
  // A new warehouse's first bookings all start together (a batch of orders): only ONE of them looks up / creates the pickup address, the rest wait for
  // that answer. Without this, every booking listed the addresses and tried to create the same one (dozens of wasted calls and a slow first wave).
  private static hubFlights = new Map<string, Promise<string>>();
  private ensureHub(w: BookingDetails['warehouse']): Promise<string> {
    const key = `${this.baseUrl}|${w.id}`;
    const running = LorrigoAdapter.hubFlights.get(key);
    if (running) return running;
    const flight = this.ensureHubOnce(w).finally(() => { LorrigoAdapter.hubFlights.delete(key); });
    LorrigoAdapter.hubFlights.set(key, flight);
    return flight;
  }
  private async ensureHubOnce(w: BookingDetails['warehouse']): Promise<string> {
    validateWarehouse(w);
    const facilityName = `${w.name} - NX${w.id.slice(0, 6)}`.slice(0, 60);
    const existing = await this.findHub(facilityName); if (existing) return existing;
    const address = [w.address1, w.address2].filter(Boolean).join(', ');
    let created: unknown;
    try {
      created = await this.call('POST', '/pickup-address', {
        facilityName, contactPersonName: w.contactName, phone: tenDigits(w.phone), email: w.email && EMAIL.test(w.email) ? w.email : undefined,
        address: /[/-]/.test(address) ? address : `${address} - ${w.city}`, // Lorrigo insists the address contains "/" or "-"
        country: 'India', pincode: w.pincode, city: w.city, state: w.state,
        isRTOAddressSame: true,
      });
    } catch (e) { // two bookings from a new warehouse at once: the other one created it a moment ago
      if (e instanceof LorrigoError && /already|exists|duplicate/i.test(e.message)) { const again = await this.findHub(facilityName); if (again) return again; }
      throw e;
    }
    const id = firstString(created, ['hub.id', 'id', 'hubId', 'data.id', 'data.hub.id', 'pickupAddress.id']) ?? findByKey(created, /^hub_?id$/i);
    if (!id) throw new LorrigoError('Lorrigo created the pickup address but did not return its id.', 502);
    return id;
  }

  /** A stable reference for the Lorrigo order: it changes when the customer, products, weight or payment change, so a corrected order is not stuck with stale data. */
  private orderRef(d: BookingDetails, request: CourierBookingRequest) {
    const fingerprint = JSON.stringify([d.consignee, d.items, d.package, request.paymentMode, request.codAmountPaise, d.warehouse.id]);
    return `${d.nexgoOrderId}-${createHash('sha1').update(fingerprint).digest('hex').slice(0, 6)}${d.undone ? `-R${d.undone}` : ''}`; // -R1, -R2 ...: an earlier booking was undone
  }

  /** The aggregator's id for an order we already sent, from our own database (no search on the aggregator needed). */
  private async knownOrder(ref: string): Promise<string | null> {
    try { return (await db.query<{ external_order_id: string }>(`SELECT external_order_id FROM aggregator_orders WHERE aggregator = 'lorrigo' AND ref = $1`, [ref])).rows[0]?.external_order_id ?? null; }
    catch { return null; } // the lookup is an optimisation: without it the aggregator is searched as before
  }
  private async rememberOrder(ref: string, externalId: string, nexgoOrderId: string): Promise<void> {
    try {
      await db.query(`INSERT INTO aggregator_orders (aggregator, ref, external_order_id, order_id, seller_id) SELECT 'lorrigo', $1, $2, o.id, o.seller_id FROM orders o WHERE o.nexgo_order_id = $3
        ON CONFLICT (aggregator, ref) DO UPDATE SET external_order_id = EXCLUDED.external_order_id`, [ref, externalId, nexgoOrderId]);
    } catch (e) { console.error('Could not remember the aggregator order id', (e as Error).message); }
  }

  /** Creates the Lorrigo order; if this exact order was already sent (an earlier courier attempt failed), the existing one is reused. */
  private async createOrReuseOrder(d: BookingDetails, request: CourierBookingRequest, hubId: string): Promise<{ id: string; hubId: string; reused?: boolean }> {
    const cod = request.paymentMode === 'cod'; const ref = this.orderRef(d, request);
    const remembered = await this.knownOrder(ref); // an earlier attempt already created it: reuse it, no create call, no search
    if (remembered) return { id: remembered, hubId, reused: true };
    const body = (hub: string) => ({
      pickupAddressId: hub, orderId: ref, orderChannel: 'CUSTOM', orderType: 'domestic',
      sellerDetails: { name: d.sellerName },
      deliveryDetails: { isBusiness: false, fullName: d.consignee.name, mobileNumber: tenDigits(d.consignee.phone), email: d.consignee.email && EMAIL.test(d.consignee.email) ? d.consignee.email : undefined, completeAddress: [d.consignee.address1, d.consignee.address2].filter(Boolean).join(', '), landmark: d.consignee.landmark || 'NA', pincode: d.consignee.pincode, city: d.consignee.city, state: d.consignee.state, billingIsSameAsDelivery: true },
      productDetails: { products: d.items.map((i) => ({ name: i.name, sku: i.sku, quantity: i.quantity, price: rupees(i.unitPricePaise) })) },
      paymentMethod: { paymentMethod: cod ? 'cod' : 'prepaid' },
      ...(cod ? { amountToCollect: rupees(request.codAmountPaise) } : {}),
      packageDetails: { deadWeight: kg(d.package.weightG), length: cm(d.package.lengthMm), breadth: cm(d.package.widthMm), height: cm(d.package.heightMm), volumetricWeight: kg(d.package.volumetricWeightG || volumetricWeightG(d.package.lengthMm ?? 100, d.package.widthMm ?? 100, d.package.heightMm ?? 100)) },
    });
    const create = async (hub: string) => {
      const order = await this.call('POST', '/orders', body(hub));
      const id = firstString(order, ['id', 'order.id', 'orderId', 'order_id', 'data.id', 'data.order.id', 'data.orderId']);
      if (!id) throw new LorrigoError('Lorrigo created the order but did not return its id.', 502);
      return id;
    };
    try { const id = await create(hubId); await this.rememberOrder(ref, id, d.nexgoOrderId); return { id, hubId }; }
    catch (e) {
      if (!(e instanceof LorrigoError)) throw e;
      // "Order Id already exists" (an earlier attempt created the order but failed at the booking step): reuse that order. Lorrigo does not always
      // answer 409 for it (seen in production: the same text under another status), so the message is checked as well.
      if (e.upstreamStatus === 409 || /order id already exists|already exists/i.test(e.detail)) {
        const id = await this.findOrderIdByRef(ref);
        if (!id) throw new LorrigoError('This order is already with the courier network but could not be matched. Please try again in a minute or contact support.', 502);
        await this.rememberOrder(ref, id, d.nexgoOrderId); // found once, never searched for again
        return { id, hubId, reused: true };
      }
      // The remembered pickup address was deleted or deactivated on Lorrigo's side: make (or find) a fresh one and retry once.
      if (d.pickupHubId && e.upstreamStatus === 400 && /hub|pickup/i.test(e.message)) { const fresh = await this.ensureHub(d.warehouse); if (fresh !== hubId) return { id: await create(fresh), hubId: fresh }; }
      throw e;
    }
  }

  /**
   * Finds a Lorrigo order by the reference we sent. Verified against the live API: GET /orders ignores every filter (orderNumber, search, ...)
   * and returns the newest orders first, so the order has to be looked for page by page (limit up to 100; answer { orders, hasMore, totalPages }).
   * Looking only at the first page (10 orders) lost any order that was not among the newest few, and a retry then failed with
   * "Order Id already exists" even though the order could simply have been reused.
   */
  private async findOrderIdByRef(ref: string): Promise<string | null> {
    for (let page = 1; page <= 30; page++) {
      const res = await this.call('GET', `/orders?page=${page}&limit=100`);
      const orders = isObj(res) && Array.isArray(res.orders) ? res.orders : [];
      const match = orders.find((o) => isObj(o) && (o.orderNumber === ref || o.order_number === ref));
      if (match) return firstString(match, ['id']);
      if (!hasNextPage(res, page, orders.length, 100)) return null;
    }
    return null;
  }

  /** The platform's wallet with Lorrigo in rupees (GET /users/me -> wallet_balance; negative means bookings are refused). Null if the answer has no balance. */
  async balance(): Promise<number | null> {
    const raw = findByKey(await this.call('GET', '/users/me'), /^wallet_?balance$/i);
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  /** The newest orders with their tracking history, for the poll fallback: awb, status and trackingEvents per order. Up to `pages` x 100 orders. */
  async recentOrders(pages = 5, wanted?: Set<string>): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    const missing = wanted ? new Set(wanted) : null; // the account is shared by every seller, so a parcel can sit far down the newest-first list
    for (let page = 1; page <= pages; page++) {
      const res = await this.call('GET', `/orders?page=${page}&limit=100`);
      const orders = isObj(res) && Array.isArray(res.orders) ? res.orders.filter(isObj) : [];
      out.push(...orders);
      if (missing) { for (const o of orders) if (o.awb) missing.delete(String(o.awb)); if (!missing.size) break; }
      if (!hasNextPage(res, page, orders.length, 100)) break;
    }
    return out;
  }

  /** Weight disputes the couriers raised on this account (GET /billing/disputes, newest first, 100 per page). Read-only. */
  async weightDisputes(maxPages = 20): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.call('GET', `/billing/disputes?page=${page}&limit=100`);
      const rows = isObj(res) && Array.isArray(res.data) ? res.data.filter(isObj) : [];
      out.push(...rows);
      const p = isObj(res) && isObj(res.pagination) ? res.pagination : null;
      if (!rows.length || !p || Number(p.page ?? page) >= Number(p.totalPages ?? page)) break;
    }
    return out;
  }

  /** Lorrigo's NDR list (GET /ndr/orders, 100 per page): one row per parcel with attempts and whether an action was taken there. Read-only. */
  async ndrOrders(maxPages = 30): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.call('GET', `/ndr/orders?page=${page}&limit=100`);
      const rows = isObj(res) && Array.isArray(res.data) ? res.data.filter(isObj) : [];
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out;
  }

  /** COD remittances Lorrigo owes / paid the platform (GET /remittance). Read-only. */
  async remittances(maxPages = 20): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.call('GET', `/remittance?page=${page}&limit=50`);
      const rows = isObj(res) && Array.isArray(res.remittanceOrders) ? res.remittanceOrders.filter(isObj) : [];
      out.push(...rows);
      const p = isObj(res) && isObj(res.pagination) ? res.pagination : null;
      if (!rows.length || !p || Number(p.page ?? page) >= Number(p.pages ?? page)) break;
    }
    return out;
  }

  /** Finds a Lorrigo order by the reference we sent., and it only lists couriers that serve this lane. */
  private async assertServiceable(lorrigoOrderId: string, courierId: string): Promise<void> {
    const res = await this.call('GET', `/shipments/${encodeURIComponent(lorrigoOrderId)}/rates`);
    const rates = isObj(res) && Array.isArray(res.rates) ? res.rates : [];
    if (!rates.some((r) => isObj(r) && r.id === courierId)) throw Object.assign(invalid('This courier does not serve this pickup/delivery pincode (Lorrigo lists it as unavailable). Choose another courier.'), { laneRefusal: true });
  }

  /** The Lorrigo order record carries shipment { id, awb } once a courier is assigned; awb is null before that. */
  private async readShipment(lorrigoOrderId: string): Promise<{ id: string | null; awb: string | null; routing: string | null }> {
    const order = await this.call('GET', `/orders/${encodeURIComponent(lorrigoOrderId)}`);
    const shipment = isObj(order) ? order.shipment : null; // the routing / sort code, if Lorrigo exposes one on the shipment, is printed on the label
    return { id: firstString(order, ['shipment.id']), awb: firstString(order, ['shipment.awb']), routing: findByKey(shipment, /^(routing(_?code)?|sort_?code|destination_?code|dest_?code)$/i) };
  }

  /** GET /shipments/:id carries the courier's own routing code (the value Lorrigo prints on its label). Never invented: null when Lorrigo has none. */
  async routingCode(providerShipmentId: string): Promise<string | null> {
    const s = await this.call('GET', `/shipments/${encodeURIComponent(providerShipmentId)}`).catch(() => null);
    return firstString(s, ['routing_code', 'routingCode', 'data.routing_code', 'shipment.routing_code']) ?? findByKey(s, /^(routing(_?code)?|sort_?code)$/i);
  }

  /** Did an earlier call already book this? Reads Lorrigo's own records; throws when they cannot be read (never "not booked" by mistake). */
  async findBooking(request: CourierBookingRequest): Promise<CourierBookingResult | null> {
    const d = request.details; if (!d) return null;
    this.deadline = 0;
    const ref = this.orderRef(d, request);
    const orderId = await this.knownOrder(ref) ?? await this.findOrderIdByRef(ref);
    if (!orderId) return null; // Lorrigo never received the order
    await this.rememberOrder(ref, orderId, d.nexgoOrderId);
    const s = await this.readShipment(orderId);
    return s.awb ? { providerShipmentId: s.id ?? orderId, awb: s.awb, labelAvailable: true, routingCode: s.routing ?? undefined } : null;
  }

  /** A booking that went through also tells the rest of the system that Lorrigo accepts bookings (any earlier refusal for balance is over). */
  async book(request: CourierBookingRequest): Promise<CourierBookingResult> {
    const out = await this.bookOnce(request);
    markWorking('lorrigo');
    return out;
  }

  private async bookOnce(request: CourierBookingRequest): Promise<CourierBookingResult> {
    const d = request.details; if (!d) throw new LorrigoError('Booking details are missing.', 502);
    this.deadline = Date.now() + 40_000; // waiting for a rate-limit pause counts too; under the proxy's 60 s for a single "Book now"
    if (!d.externalServiceId) throw invalid('This courier service is not mapped to a Lorrigo courier.');
    validate(d, request);
    const hubId = d.pickupHubId ?? await this.ensureHub(d.warehouse);
    const order = await this.createOrReuseOrder(d, request, hubId);
    const result = (awb: string, id: string | null, routing: string | null = null): CourierBookingResult => ({ providerShipmentId: id ?? order.id, awb, labelAvailable: true, routingCode: routing ?? undefined, pickupHubId: order.hubId !== d.pickupHubId ? order.hubId : undefined });

    // An earlier attempt may already have shipped this order (our side rolled back, or the response was lost): reuse it, never ship twice.
    // Only an order that already existed can have shipped before; a freshly created one cannot, so the extra lookup is skipped (one call fewer per booking).
    const earlier = order.reused ? await this.readShipment(order.id) : { id: null, awb: null, routing: null }; if (earlier.awb) return result(earlier.awb, earlier.id, earlier.routing);
    await this.assertServiceable(order.id, d.externalServiceId);
    let shipment: unknown = null;
    try {
      shipment = await this.call('POST', '/shipments', { order_id: order.id, courier_id: d.externalServiceId });
    } catch (e) {
      // Timeout / 5xx: Lorrigo may have booked anyway. A refusal can also mean "already shipped" (an earlier answer was lost), so the order is read before it is believed.
      // When it cannot be read after a timeout, the ORIGINAL error goes up: the outcome is unknown and the reconciler finds out.
      // Not after a 429: Lorrigo refused that request unprocessed, so there is nothing to read back (on Shiprocket such read-backs became most of the refused calls).
      if (e instanceof LorrigoError && e.upstreamStatus !== 429 && !isBalanceRefusal(e.message)) { const after = await this.readShipment(order.id).catch(() => null); if (after?.awb) return result(after.awb, after.id, after.routing); }
      if (e instanceof LorrigoError && isBalanceRefusal(e.message)) {
        console.error('Lorrigo refused a booking for balance: top the wallet up or raise the credit limit to resume bookings.'); // the platform's problem, not the seller's
        await markRefused('lorrigo'); // recorded for every process: bookings are on hold until Lorrigo accepts again
        // Every courier on this aggregator shares that balance, so trying the next courier (or retrying) cannot help: stop at once with one clear message.
        throw new LorrigoError(BOOKING_PAUSED, 503, 402);
      }
      throw e;
    }
    // The booking answer may already carry the AWB and the shipment id (the id is what /shipments/:id/cancel takes): then there is nothing to look up.
    const answeredAwb = firstString(shipment, ['shipment.awb', 'data.shipment.awb', 'awb', 'data.awb', 'awb_number', 'data.awb_number']);
    const answeredId = firstString(shipment, ['shipment.id', 'data.shipment.id', 'shipment_id', 'shipmentId', 'data.shipment_id']);
    const after = answeredAwb && answeredId
      ? { id: answeredId, awb: answeredAwb, routing: findByKey(isObj(shipment) ? (shipment.shipment ?? shipment.data ?? shipment) : shipment, /^(routing(_?code)?|sort_?code|destination_?code|dest_?code)$/i) }
      : await this.readShipment(order.id).catch(() => ({ id: null, awb: null, routing: null })); // authoritative otherwise: it also holds the shipment id
    const awb = after.awb ?? firstString(shipment, ['awb', 'awb_number', 'awbNumber', 'shipment.awb', 'data.awb', 'data.shipment.awb']) ?? findByKey(shipment, /^(awb|awb_?number|waybill|tracking_?(number|id))$/i);
    if (!awb) throw new LorrigoError('Lorrigo did not return an AWB for this shipment. Check the shipment in the Lorrigo dashboard before booking again.', 502);
    const shipmentId = after.id ?? firstString(shipment, ['shipment.id', 'shipment_id', 'shipmentId', 'data.shipment.id']);
    // The routing code (on the shipment record, rarely on the order) is NOT fetched here: that was one more courier call while the seller waited.
    // recordBooking fetches it in the background right after the booking is saved, and the label page fills any that are still missing.
    return result(awb, shipmentId, after.routing);
  }

  // POST /ndr/action, verified live by validation errors: body { ndrId, actionType, comment }; ndrId is the AWB (a wrong one answers "Shipment not found for AWB"),
  // actionType is one of reattempt | return | cancel. The success response could not be observed (no NDR exists on the account), so only a failure is read.
  async ndrAction(awb: string, action: NdrCourierAction, comment: string): Promise<void> {
    const res = await this.call('POST', '/ndr/action', { ndrId: awb, actionType: action, comment: comment.slice(0, 500) || 'Seller action from NEXGO' });
    if (isObj(res) && res.success === false) throw new LorrigoError(typeof res.message === 'string' ? res.message : 'Lorrigo did not accept the NDR action.', 502);
  }

  async cancel(providerShipmentId: string): Promise<void> {
    try { await this.call('POST', `/shipments/${encodeURIComponent(providerShipmentId)}/cancel`, {}); }
    catch (e) {
      // Only an explicit "already cancelled" counts as done. A 404 is NOT treated that way: with a wrong shipment id it would let NEXGO refund
      // the seller while the courier still ships the parcel.
      if (e instanceof LorrigoError && /already (been )?cancel+ed/i.test(e.message)) return;
      throw e;
    }
  }
}
