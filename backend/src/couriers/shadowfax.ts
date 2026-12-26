import { createHash } from 'node:crypto';
import { addressLines } from '../shared/orderValues.js';
import { sellerSafeMessage, BOOKING_PAUSED } from '../lib/sellerSafeError.js';
import { isBalanceRefusal, markRefused, markWorking } from '../lib/aggregatorRefusals.js';
import { limiterFor } from './aggregatorLimiterShared.js';
import { db } from '../db/client.js';
import type { BookingDetails, CourierAdapter, CourierBookingRequest, CourierBookingResult, NdrCourierAction } from './types.js';

// Shadowfax booked directly (https://developer.shadowfax.in, forward logistics), one adapter per account (its own token). Booking is ONE call:
//   GET /v1/clients/serviceability/?service=customer_delivery&pincodes=<dest>  (is the pincode served with this order_service?)
//   POST /v3/clients/orders/  (pickup + return address travel with every order; answers HTTP 200 for refusals too: message "Success" | "Failure")
// Cancel = POST /v3/clients/orders/cancel/ {request_id: awb}. Tracking = callback (webhook) + POST /v4/clients/bulk_track/ (50 AWBs a call).
// Built from the public documentation and a fake Shadowfax server; NOT yet run against the live accounts: book one test order per account first.
// NDR = POST /v3/clients/order_update/ {awb_number, status_update: {status: reopen_ndr | rto}} (its success answer is not documented).
// Unconfirmed in the docs: the exact pickup_type value for a seller warehouse ("seller" is the docs example; "warehouse" also exists).

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const rupees = (paise: number) => Math.round(paise) / 100;
const kg = (grams: number) => Math.round(Math.max(grams, 1)) / 1000;
// The pincode check names a service differently per client type (docs: Regular = "Marketplace", Surface = "Surface_Mkt" for seller-pickup clients).
const SERVICE_NAMES: Record<string, string[]> = { regular: ['regular', 'marketplace'], surface: ['surface', 'surface_mkt'] };
const tenDigits = (phone: string) => phone.replace(/\D/g, '').slice(-10);

export class ShadowfaxError extends Error {
  readonly expose = true; // safe to show the seller (see the error handler in app.ts)
  readonly detail: string;
  laneRefusal?: boolean;
  constructor(message: string, readonly statusCode: number, readonly upstreamStatus?: number) { super(sellerSafeMessage(message)); this.detail = message; }
}
const invalid = (m: string) => new ShadowfaxError(m, 422);
const lane = (m: string) => Object.assign(new ShadowfaxError(m, 422), { laneRefusal: true });

/** The reason inside a Shadowfax answer: `errors` may be a string, a list or an object; other endpoints use `error`, `message` or `responseMsg`. */
export function reasonIn(json: unknown): string {
  if (typeof json === 'string') return json.slice(0, 300);
  if (!isObj(json)) return '';
  const flat = (v: unknown): string => typeof v === 'string' ? v : Array.isArray(v) ? v.map(flat).join(' ') : isObj(v) ? Object.entries(v).map(([k, x]) => `${k}: ${flat(x)}`).join(' ') : '';
  const text = flat(json.errors) || flat(json.error) || (json.message !== 'Failure' ? flat(json.message) : '') || flat(json.responseMsg);
  return text.trim().slice(0, 300);
}

function validate(d: BookingDetails, request: CourierBookingRequest) {
  if (!/^[6-9]\d{9}$/.test(tenDigits(d.consignee.phone))) throw invalid('The customer mobile number is not valid for this courier (10 digits starting 6-9). Correct it in Track > Channel orders.');
  if (!/^\d{6}$/.test(d.consignee.pincode) || d.consignee.pincode === '000000') throw invalid('The customer pincode is missing or not valid. Correct it in Track > Channel orders.');
  if (d.consignee.name.trim().length < 2) throw invalid('The customer name is missing.');
  if (d.consignee.address1.trim().length < 3 || /^address missing$/i.test(d.consignee.address1.trim())) throw invalid('The customer address is missing. Correct it in Track > Channel orders.');
  if (!d.items.length) throw invalid('The order has no products.');
  // Shadowfax requires an e-way bill number + the seller's GSTIN from ₹50,000.
  if (d.items.reduce((s, i) => s + i.unitPricePaise * i.quantity, 0) >= 5_000_000) {
    if (!d.ewayBillNumber) throw invalid('Parcels worth ₹50,000 or more need an e-way bill. Add its 12-digit number in Track > Edit order, then book again.');
    if (!d.sellerGstin) throw invalid('Parcels worth ₹50,000 or more need your GSTIN with the e-way bill. Add it in Settings > KYC, then book again.');
  }
  if (request.paymentMode === 'cod' && !(request.codAmountPaise > 0)) throw invalid('A cash-on-delivery order needs an amount to collect.');
  const w = d.warehouse;
  if (!/^[6-9]\d{9}$/.test(tenDigits(w.phone))) throw invalid(`The pickup warehouse "${w.name}" needs a 10-digit mobile number (starting 6-9) before it can be used with this courier.`);
  if (!/^\d{6}$/.test(w.pincode)) throw invalid(`The pickup warehouse "${w.name}" needs a valid 6-digit pincode.`);
}

export class ShadowfaxAdapter implements CourierAdapter {
  readonly providerCode: string;
  private readonly limiter;
  constructor(private readonly aggregator: string, private readonly token: string, private readonly baseUrl = 'https://dale.shadowfax.in/api') {
    this.providerCode = aggregator; this.limiter = limiterFor(aggregator);
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown, attempt = 0): Promise<{ status: number; json: unknown }> {
    const t0 = Date.now(); let status: number; let text: string;
    try {
      ({ status, text } = await this.limiter.run(async () => {
        const r = await fetch(`${this.baseUrl}${path}`, { method, headers: { authorization: `Token ${this.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
        return { status: r.status, text: await r.text() };
      }));
    } catch { throw new ShadowfaxError('The courier did not respond in time. Try again.', 502); }
    let json: unknown = text; try { json = text ? JSON.parse(text) : null; } catch { /* plain text, e.g. the insufficient-wallet answer */ }
    console.log(JSON.stringify({ evt: 'aggregator.call', aggregator: this.aggregator, method, path: path.split('?')[0].replace(/\/[A-Z0-9]{8,}\//g, '/:awb/'), status, ms: Date.now() - t0 }));
    if (status === 429) {
      this.limiter.tooMany(1000);
      if (attempt < 3) return this.call(method, path, body, attempt + 1);
      throw new ShadowfaxError('The courier is rate limiting requests right now. Try again in a minute.', 502, 429);
    }
    if (status >= 500) { this.limiter.strained(); if (method === 'GET' && attempt < 2) return this.call(method, path, body, attempt + 1); }
    else this.limiter.ok();
    return { status, json };
  }
  private fail(status: number, json: unknown, what: string): never {
    const why = reasonIn(json) || `error ${status}`;
    if (status === 401 || status === 403) throw new ShadowfaxError(`Shadowfax refused the API token (${why}). Please contact support.`, 502, status);
    throw new ShadowfaxError(`Shadowfax ${what}: ${why}`, status >= 500 ? 502 : 422, status);
  }

  /** Is the destination served, with this account's order service? Non-served pincodes are simply absent from the answer (the docs also list a 401 for that). */
  private async assertServiceable(pincode: string, service: string): Promise<void> {
    const { status, json } = await this.call('GET', `/v1/clients/serviceability/?service=customer_delivery&pincodes=${pincode}`);
    const list = Array.isArray(json) ? json : isObj(json) && Array.isArray(json.data) ? json.data : isObj(json) && Array.isArray(json.results) ? json.results : null;
    if (status === 401 && list === null && !/token|credential|authenticat/i.test(reasonIn(json))) throw lane(`This courier does not deliver to ${pincode}. Choose another courier.`);
    if (status !== 200 || list === null) this.fail(status, json, 'serviceability check failed');
    const row = list.find((x) => isObj(x) && String(x.code) === pincode) as Json | undefined;
    if (!row) throw lane(`This courier does not deliver to ${pincode}. Choose another courier.`);
    const services = Array.isArray(row.services) ? row.services.map(String) : [];
    if (services.length && !services.some((s) => (SERVICE_NAMES[service.toLowerCase()] ?? [service.toLowerCase()]).includes(s.toLowerCase()))) throw lane(`This courier delivers to ${pincode} only with ${services.join(' / ')}, not ${service}. Choose another courier.`);
  }

  /** Test connection: the pincode check for Mumbai GPO, which books nothing. A refused token answers 401/403. */
  async ping(): Promise<string> {
    const { status, json } = await this.call('GET', '/v1/clients/serviceability/?service=customer_delivery&pincodes=400001');
    if (status !== 200) this.fail(status, json, 'refused the test call');
    const list = Array.isArray(json) ? json : isObj(json) && Array.isArray(json.data) ? json.data : [];
    const row = list.find((x) => isObj(x) && String(x.code) === '400001') as Json | undefined;
    return `Connected. Pincode 400001: ${row && Array.isArray(row.services) && row.services.length ? row.services.join(', ') : 'not served by this account'}.`;
  }

  /** Our order reference (client_order_id): changes when the order's data changes, so a corrected order is a new Shadowfax order. */
  private orderRef(d: BookingDetails, request: CourierBookingRequest) {
    const fingerprint = JSON.stringify([d.consignee, d.items, d.package, request.paymentMode, request.codAmountPaise, d.warehouse.id]);
    return `${d.nexgoOrderId}-${createHash('sha1').update(fingerprint).digest('hex').slice(0, 6)}${d.undone ? `-R${d.undone}` : ''}`;
  }
  private async remember(ref: string, awb: string, nexgoOrderId: string) {
    try {
      await db.query(`INSERT INTO aggregator_orders (aggregator, ref, external_order_id, order_id, seller_id) SELECT $1, $2, $3, o.id, o.seller_id FROM orders o WHERE o.nexgo_order_id = $4
        ON CONFLICT (aggregator, ref) DO UPDATE SET external_order_id = EXCLUDED.external_order_id`, [this.aggregator, ref, awb, nexgoOrderId]);
    } catch (e) { console.error('Could not remember the Shadowfax AWB', (e as Error).message); }
  }

  async book(request: CourierBookingRequest): Promise<CourierBookingResult> {
    const d = request.details; if (!d) throw new ShadowfaxError('Booking details are missing.', 502);
    const service = d.externalServiceId; if (!service) throw invalid('This courier service is not set up for booking yet.');
    validate(d, request);
    await this.assertServiceable(d.consignee.pincode, service);
    const ref = this.orderRef(d, request); const cod = request.paymentMode === 'cod';
    const itemsTotal = d.items.reduce((s, i) => s + i.unitPricePaise * i.quantity, 0);
    const delivery = addressLines(d.consignee.address1, [d.consignee.address2, d.consignee.landmark].filter(Boolean).join(', '), 190);
    if (!delivery) throw invalid('This courier needs the delivery address including the landmark to fit on two lines of 190 characters each. Shorten it in Track or choose another courier.');
    const w = d.warehouse;
    const place = { name: w.contactName || w.name, contact: tenDigits(w.phone), address_line_1: w.address1, address_line_2: w.address2 ?? '', city: w.city, state: w.state, pincode: Number(w.pincode) };
    const body = {
      order_details: {
        client_order_id: ref, actual_weight: kg(d.package.weightG), volumetric_weight: kg(d.package.volumetricWeightG),
        product_value: rupees(itemsTotal), total_amount: rupees(cod ? request.codAmountPaise : itemsTotal),
        payment_mode: cod ? 'cod' : 'prepaid', cod_amount: cod ? rupees(request.codAmountPaise) : 0, order_service: service,
        ...(d.ewayBillNumber ? { eway_bill: d.ewayBillNumber, gstin_number: d.sellerGstin ?? undefined } : {}),
      },
      customer_details: { name: d.consignee.name.trim(), contact: tenDigits(d.consignee.phone), address_line_1: delivery.addressLine1, address_line_2: delivery.addressLine2 ?? '', city: d.consignee.city, state: d.consignee.state, pincode: Number(d.consignee.pincode) },
      pickup_details: { pickup_type: 'seller', ...place },
      return_details: { return_type: 'seller', ...place },
      product_details: d.items.map((i) => ({ sku_name: i.name.slice(0, 120), sku_id: (i.sku || i.name).slice(0, 40), price: rupees(i.unitPricePaise), quantity: i.quantity, category: 'General' })),
    };
    const { status, json } = await this.call('POST', '/v3/clients/orders/', body);
    const awb = isObj(json) && isObj(json.data) && typeof json.data.awb_number === 'string' && json.data.awb_number
      ? json.data.awb_number
      : isObj(json) && typeof json.AWB === 'string' && json.AWB ? json.AWB : null; // a repeated client_order_id answers "Failure" with the existing AWB: reuse it
    if (status === 200 && awb) {
      await this.remember(ref, awb, d.nexgoOrderId); markWorking(this.aggregator);
      return { providerShipmentId: awb, awb, labelAvailable: false };
    }
    const why = reasonIn(json);
    if (isBalanceRefusal(why)) { await markRefused(this.aggregator); throw new ShadowfaxError(BOOKING_PAUSED, 503, 402); }
    if (status === 200) throw /servic|pincode/i.test(why) ? lane(`This courier cannot take this parcel: ${why}`) : new ShadowfaxError(`Shadowfax did not accept the order: ${why || 'no reason given'}`, 422, 422);
    this.fail(status, json, 'did not accept the order');
  }

  /** Booking is one call whose AWB is remembered as soon as it arrives; without that record nobody can tell, so this throws (manual check), never "not booked". */
  async findBooking(request: CourierBookingRequest): Promise<CourierBookingResult | null> {
    const d = request.details; if (!d) return null;
    const awb = (await db.query<{ external_order_id: string }>(`SELECT external_order_id FROM aggregator_orders WHERE aggregator = $1 AND ref = $2`, [this.aggregator, this.orderRef(d, request)])).rows[0]?.external_order_id;
    if (!awb) throw new ShadowfaxError('No record of a Shadowfax AWB for this booking, so it cannot be looked up automatically. Check the Shadowfax 360 panel by hand.', 502);
    return { providerShipmentId: awb, awb, labelAvailable: false };
  }

  async cancel(providerShipmentId: string): Promise<void> {
    const { status, json } = await this.call('POST', '/v3/clients/orders/cancel/', { request_id: providerShipmentId, cancel_remarks: 'Cancelled by the seller on NEXGO' });
    const code = isObj(json) ? Number(json.responseCode) : NaN;
    if (status === 200 && (code === 200 || !Number.isFinite(code))) return;
    if (/already\s+cancel/i.test(reasonIn(json))) return; // only an explicit "already cancelled" counts as done, never "not found"
    this.fail(status, json, 'did not cancel the shipment');
  }

  /** The seller's NDR answer. Reattempt (also reschedule / new address) = reopen_ndr, sent with the order's current delivery address and phone when
   *  the seller corrected them on the NDR board (NEXGO saves the correction on the order first); return or cancel = rto. */
  async ndrAction(awb: string, action: NdrCourierAction): Promise<void> {
    const c = action === 'reattempt' ? (await db.query<{ full_name: string; phone: string; address_line_1: string; address_line_2: string | null; landmark: string | null; city: string; state: string; pincode: string }>(
      `SELECT c.full_name, c.phone, c.address_line_1, c.address_line_2, c.landmark, c.city, c.state, c.pincode FROM shipments s JOIN orders o ON o.id = s.order_id JOIN customers c ON c.id = o.customer_id
        WHERE s.awb = $1 AND EXISTS (SELECT 1 FROM ndr_cases n WHERE n.shipment_id = s.id AND n.resolution_action = 'address_update') LIMIT 1`, [awb])).rows[0] : undefined;
    const lines = c && addressLines(c.address_line_1, [c.address_line_2, c.landmark].filter(Boolean).join(', '), 190);
    const delivery = c && lines ? { delivery_details: { name: c.full_name, contact: tenDigits(c.phone), address_line_1: lines.addressLine1, address_line_2: lines.addressLine2 ?? '', city: c.city, state: c.state, pincode: Number(c.pincode) } } : {};
    const { status, json } = await this.call('POST', '/v3/clients/order_update/', { awb_number: awb, ...delivery, status_update: { status: action === 'reattempt' ? 'reopen_ndr' : 'rto' } });
    if (status === 200 && !(isObj(json) && /fail/i.test(String(json.message ?? '')))) return; // docs: 200 {"message": "Request accepted."}
    this.fail(status, json, 'did not accept the NDR instruction');
  }

  /** Tracking for up to 50 AWBs (POST /v4/clients/bulk_track/); unknown AWBs are left out of the answer. */
  async track(awbs: string[]): Promise<unknown[]> {
    const { status, json } = await this.call('POST', '/v4/clients/bulk_track/', { awb_numbers: awbs.slice(0, 50) });
    if (status !== 200) this.fail(status, json, 'tracking failed');
    return isObj(json) && Array.isArray(json.data) ? json.data : [];
  }
}
