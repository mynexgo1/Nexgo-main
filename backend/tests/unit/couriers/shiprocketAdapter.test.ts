import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShiprocketAdapter } from '../../../src/couriers/shiprocket.js';
import { BOOKING_PAUSED } from '../../../src/lib/sellerSafeError.js';
import type { BookingDetails, CourierBookingRequest } from '../../../src/couriers/types.js';

// Our own memory of orders already sent (aggregator_orders): a stub that can be told an order is already known.
const known = vi.hoisted(() => ({ value: null as string | null }));
const dbQuery = vi.hoisted(() => vi.fn(async (sql: string) => ({ rows: /SELECT external_order_id/.test(sql) && known.value ? [{ external_order_id: known.value }] : [] as unknown[] })));
vi.mock('../../../src/db/client.js', () => ({ db: { query: dbQuery }, withTransaction: vi.fn(), withSellerTransaction: vi.fn() }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const details = (over: Partial<BookingDetails> = {}): BookingDetails => ({
  sellerName: 'Acme', orderNumber: 'A1', nexgoOrderId: 'NX26110100001', externalServiceId: '10', pickupHubId: null,
  warehouse: { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', name: 'Main', contactName: 'Owner', phone: '9876543210', email: null, address1: '5 Test Lane', address2: null, city: 'Kolkata', state: 'West Bengal', pincode: '700001' },
  consignee: { name: 'Buyer One', phone: '9876543211', email: null, address1: '12 Road', address2: null, landmark: 'Near park', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' },
  items: [{ name: 'Shirt', sku: 'S1', quantity: 2, unitPricePaise: 40000, weightG: 200 }],
  package: { weightG: 500, lengthMm: 200, widthMm: 150, heightMm: 100, volumetricWeightG: 100 }, ...over,
});
const request = (over: Partial<CourierBookingRequest> = {}): CourierBookingRequest => ({ reference: 'r1', destinationPincode: '400001', weightG: 500, paymentMode: 'cod', codAmountPaise: 89900, details: details(), ...over });

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
function fakeShiprocket(handlers: Record<string, Handler>) {
  const calls: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input); const path = url.pathname.replace('/v1/external', ''); const method = init.method ?? 'GET';
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: headers.authorization ?? null });
    const h = handlers[`${method} ${path}`]; return h ? h(url, init) : json({ message: `no handler for ${method} ${path}` }, 404);
  }));
  return calls;
}
const happy = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
  'POST /auth/login': () => json({ token: 'tok-1' }),
  'GET /settings/company/pickup': () => json({ data: { shipping_address: [] } }),
  'POST /settings/company/addpickup': () => json({ success: true }),
  'POST /orders/create/adhoc': () => json({ order_id: 5001, shipment_id: 6001, status: 'NEW' }),
  'GET /courier/serviceability/': () => json({ data: { available_courier_companies: [{ courier_company_id: 10, courier_name: 'Delhivery', rate: 60 }, { courier_company_id: 11, courier_name: 'Xpressbees' }] } }),
  'POST /courier/assign/awb': () => json({ awb_assign_status: 1, response: { data: { awb_code: 'SR123456789', courier_name: 'Delhivery' } } }),
  'POST /courier/generate/pickup': () => json({ pickup_status: 1 }),
  ...over,
});
const adapter = () => new ShiprocketAdapter('api@example.com', 'pw', 'https://sr.test');

describe('Shiprocket adapter: booking', () => {
  beforeEach(() => { known.value = null; dbQuery.mockClear(); });
  afterEach(() => vi.unstubAllGlobals());

  it('books: pickup location, order, serviceability check, AWB, pickup request, with the right fields', async () => {
    const calls = fakeShiprocket(happy());
    const out = await new ShiprocketAdapter('api-a@example.com', 'pw', 'https://sr-a.test').book(request());
    expect(out.awb).toBe('SR123456789');
    expect(out.providerShipmentId).toBe('5001'); // the ORDER id: that is what cancel needs
    expect(out.pickupHubId).toMatch(/^NX-/);
    await vi.waitFor(() => expect(calls.some((c) => c.path === '/courier/generate/pickup')).toBe(true)); // the pickup request follows the booking in the background lane
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /auth/login', 'GET /settings/company/pickup', 'POST /settings/company/addpickup', 'GET /courier/serviceability/', 'POST /orders/create/adhoc', 'POST /courier/assign/awb', 'POST /courier/generate/pickup']);
    const order = calls.find((c) => c.path === '/orders/create/adhoc')!.body as Record<string, unknown>;
    expect(order).toMatchObject({ payment_method: 'COD', sub_total: 899, weight: 0.5, length: 20, breadth: 15, height: 10, billing_pincode: '400001', billing_phone: '9876543211', shipping_is_billing: true, billing_country: 'India', pickup_location: out.pickupHubId });
    expect((order.order_items as { selling_price: number; units: number }[])[0]).toMatchObject({ selling_price: 400, units: 2 });
    expect(String(order.order_id)).toMatch(/^NX26110100001-[0-9a-f]{6}$/);
    expect(calls.find((c) => c.path === '/courier/assign/awb')!.body).toEqual({ shipment_id: '6001', courier_id: '10' });
    expect(calls.find((c) => c.path === '/courier/generate/pickup')!.body).toEqual({ shipment_id: [6001] });
    expect(calls.filter((c) => c.path !== '/auth/login').every((c) => c.auth === 'Bearer tok-1')).toBe(true);
  });

  it('prepaid orders say Prepaid and use the items total', async () => {
    const calls = fakeShiprocket(happy());
    await new ShiprocketAdapter('api-b@example.com', 'pw', 'https://sr-b.test').book(request({ paymentMode: 'prepaid', codAmountPaise: 0 }));
    expect(calls.find((c) => c.path === '/orders/create/adhoc')!.body).toMatchObject({ payment_method: 'Prepaid', sub_total: 800 });
    expect((calls.find((c) => c.path === '/courier/serviceability/') as unknown as { path: string }).path).toBe('/courier/serviceability/');
  });

  it('logs in once and reuses the token for the next booking', async () => {
    const calls = fakeShiprocket(happy({ 'GET /settings/company/pickup': () => json({ data: { shipping_address: [{ pickup_location: 'NX-aaaaaaaabb' }] } }) }));
    const a = new ShiprocketAdapter('api-c@example.com', 'pw', 'https://sr-c.test');
    await a.book(request()); await a.book(request({ details: details({ nexgoOrderId: 'NX26110100002' }) }));
    expect(calls.filter((c) => c.path === '/auth/login')).toHaveLength(1);
  });

  it('logs in again once when a call answers 401 (an expired token)', async () => {
    let first = true; let logins = 0;
    fakeShiprocket(happy({
      'POST /auth/login': () => { logins++; return json({ token: `tok-${logins}` }); },
      'POST /orders/create/adhoc': () => { if (first) { first = false; return json({ message: 'Unauthenticated' }, 401); } return json({ order_id: 5002, shipment_id: 6002 }); },
    }));
    const out = await new ShiprocketAdapter('api-d@example.com', 'pw', 'https://sr-d.test').book(request());
    expect(out.awb).toBe('SR123456789'); expect(logins).toBe(2);
  });

  it('an empty courier wallet is the "booking paused" refusal (503), so the queue keeps the order', async () => {
    fakeShiprocket(happy({ 'POST /courier/assign/awb': () => json({ message: 'Insufficient wallet balance. Please recharge your wallet.' }, 422) }));
    await expect(new ShiprocketAdapter('api-e@example.com', 'pw', 'https://sr-e.test').book(request())).rejects.toMatchObject({ statusCode: 503, message: BOOKING_PAUSED });
  });
  // BOOK-004: the hold must be on record (for the API AND the worker) before this booking reports its failure.
  it('records the aggregator refusal BEFORE the booking fails (awaited, not fire-and-forget)', async () => {
    fakeShiprocket(happy({ 'POST /courier/assign/awb': () => json({ message: 'Insufficient wallet balance. Please recharge your wallet.' }, 422) }));
    dbQuery.mockClear();
    const err = await new ShiprocketAdapter('api-w@example.com', 'pw', 'https://sr-w.test').book(request({ details: details({ pickupHubId: 'NX-hub' }) })).catch((e) => e);
    expect(err.statusCode).toBe(503);
    expect(dbQuery.mock.calls.some((c) => /UPDATE courier_aggregators SET last_refused_at/.test(String(c[0])) && (c[1] as string[])[0] === 'shiprocket')).toBe(true);
  });

  // Over-broad matching used to pause every seller's bookings on a provider because of an unrelated message.
  it('an unrelated refusal ("Insufficient address") is a normal 422 for that order and does NOT pause the provider', async () => {
    fakeShiprocket(happy({ 'POST /courier/assign/awb': () => json({ message: 'Insufficient address details for this pincode' }, 422) }));
    dbQuery.mockClear();
    const err = await new ShiprocketAdapter('api-x@example.com', 'pw', 'https://sr-x.test').book(request({ details: details({ pickupHubId: 'NX-hub' }) })).catch((e) => e);
    expect(err.statusCode).toBe(422);
    expect(err.message).not.toBe(BOOKING_PAUSED);
    expect(dbQuery.mock.calls.some((c) => /last_refused_at/.test(String(c[0])))).toBe(false);
  });

  it('the same refusal inside a 200 answer ({ awb_assign_status: 0 }) is also "paused"', async () => {
    fakeShiprocket(happy({ 'POST /courier/assign/awb': () => json({ awb_assign_status: 0, message: 'Low wallet balance' }) }));
    await expect(new ShiprocketAdapter('api-f@example.com', 'pw', 'https://sr-f.test').book(request())).rejects.toMatchObject({ statusCode: 503, message: BOOKING_PAUSED });
  });

  it('a courier that does not serve the lane is a 422 lane refusal (next courier is tried, remembered for 24 h) and nothing is booked', async () => {
    const calls = fakeShiprocket(happy({ 'GET /courier/serviceability/': () => json({ data: { available_courier_companies: [{ courier_company_id: 99, courier_name: 'Other' }] } }) }));
    await expect(new ShiprocketAdapter('api-g@example.com', 'pw', 'https://sr-g.test').book(request())).rejects.toMatchObject({ statusCode: 422, laneRefusal: true });
    expect(calls.some((c) => c.path === '/courier/assign/awb')).toBe(false);
  });

  // Seen live 2026-12-18: 0.15 kg in a 30x25x5 cm box passed the check (no box size sent), then Delhivery 250gm gave no AWB.
  it('the price check carries the box size, and a refusal names the box', async () => {
    let asked: URLSearchParams | null = null;
    const calls = fakeShiprocket(happy({ 'GET /courier/serviceability/': (url) => { asked = url.searchParams; return json({ status: 404, message: 'No Courier serviceable for entered pincodes.' }); } }));
    const big = { weightG: 150, lengthMm: 300, widthMm: 250, heightMm: 50, volumetricWeightG: 750 };
    const err = await new ShiprocketAdapter('api-y@example.com', 'pw', 'https://sr-y.test').book(request({ details: details({ pickupHubId: 'NX-hub', package: big }) })).catch((e) => e);
    expect(Object.fromEntries(asked!)).toMatchObject({ weight: '0.15', length: '30', breadth: '25', height: '5', courier_company_id: '10' });
    expect(err).toMatchObject({ statusCode: 422, laneRefusal: true });
    expect(err.message).toMatch(/0\.75 kg \(by its 30x25x5 cm box; actual weight 0\.15 kg\)/);
    expect(err.message).toMatch(/choose another courier\.$/); // not cut off by the 300-character limit
    expect(calls.some((c) => c.path === '/orders/create/adhoc')).toBe(false);
  });

  it('a parcel too heavy for the chosen product goes whole on the next product of the same company; a closed lane does not', async () => {
    const parcel = { weightG: 600, lengthMm: 100, widthMm: 100, heightMm: 100, volumetricWeightG: 200 };
    const only = (ok: string, message: string) => happy({ 'GET /courier/serviceability/': (url) => (url.searchParams.get('courier_company_id') === ok ? json({ data: { available_courier_companies: [{ courier_company_id: Number(ok) }] } }) : json({ message }, 404)) });
    const book = (n: string) => new ShiprocketAdapter(`api-p${n}@example.com`, 'pw', `https://sr-p${n}.test`).book(request({ details: details({ pickupHubId: 'NX-hub', package: parcel, heavierServiceIds: ['42', '43'] }) })).catch((e) => e);
    let calls = fakeShiprocket(only('43', 'No Courier serviceable for entered pincodes.'));
    expect(await book('1')).toMatchObject({ awb: 'SR123456789' });
    expect(calls.filter((c) => c.path === '/courier/assign/awb').map((c) => (c.body as { courier_id: string }).courier_id)).toEqual(['43']);
    expect(calls.filter((c) => c.path === '/orders/create/adhoc').map((c) => c.body)).toEqual([expect.objectContaining({ weight: 0.6, sub_total: 899, payment_method: 'COD' })]);
    calls = fakeShiprocket(only('43', 'Selected courier not available between 700001 and 400001'));
    expect(await book('2')).toMatchObject({ statusCode: 422, laneRefusal: true });
    expect(calls.some((c) => c.path === '/orders/create/adhoc')).toBe(false);
  });

  it('a 200 refusal shows the courier\'s nested reason; a nested balance reason pauses bookings; no reason is never "error 200"', async () => {
    const refusal = (data: unknown) => happy({ 'POST /courier/assign/awb': () => json({ awb_assign_status: 0, response: { data } }) });
    const book = (n: string) => new ShiprocketAdapter(`api-z${n}@example.com`, 'pw', `https://sr-z${n}.test`).book(request({ details: details({ pickupHubId: 'NX-hub' }) })).catch((e) => e);
    fakeShiprocket(refusal({ awb_assign_error: 'Courier is temporarily disabled' }));
    expect(await book('1')).toMatchObject({ statusCode: 422, message: expect.stringContaining('Courier is temporarily disabled') });
    fakeShiprocket(refusal({ awb_assign_error: 'Insufficient wallet balance' }));
    expect(await book('2')).toMatchObject({ statusCode: 503, message: BOOKING_PAUSED });
    fakeShiprocket(refusal({}));
    const none = await book('3'); expect(none.statusCode).toBe(422); expect(none.message).toMatch(/gave no reason/); expect(none.message).not.toMatch(/200/);
  });

  it('bad customer data is refused before any call', async () => {
    const calls = fakeShiprocket(happy());
    const a = new ShiprocketAdapter('api-h@example.com', 'pw', 'https://sr-h.test');
    await expect(a.book(request({ details: details({ consignee: { ...details().consignee, phone: '12345' } }) }))).rejects.toMatchObject({ statusCode: 422 });
    await expect(a.book(request({ details: details({ consignee: { ...details().consignee, pincode: '0' } }) }))).rejects.toMatchObject({ statusCode: 422 });
    await expect(a.book(request({ paymentMode: 'cod', codAmountPaise: 0 }))).rejects.toMatchObject({ statusCode: 422 });
    expect(calls).toHaveLength(0);
  });

  it('an unmapped courier service is refused', async () => {
    fakeShiprocket(happy());
    await expect(new ShiprocketAdapter('api-i@example.com', 'pw', 'https://sr-i.test').book(request({ details: details({ externalServiceId: null }) }))).rejects.toMatchObject({ statusCode: 422 });
  });

  it('retries reuse the order we already sent (no second order) and an AWB that already exists is not booked twice', async () => {
    known.value = '5001:6001';
    const calls = fakeShiprocket(happy({ 'GET /orders/show/5001': () => json({ data: { shipments: { awb: 'SR-OLD-AWB' } } }) }));
    const out = await new ShiprocketAdapter('api-j@example.com', 'pw', 'https://sr-j.test').book(request({ details: details({ pickupHubId: 'NX-hub' }) }));
    expect(out.awb).toBe('SR-OLD-AWB'); expect(out.providerShipmentId).toBe('5001');
    expect(calls.some((c) => c.path === '/orders/create/adhoc')).toBe(false);
    expect(calls.some((c) => c.path === '/courier/assign/awb')).toBe(false);
  });
  it('a remembered order that has no AWB yet goes on to the AWB step with the remembered shipment id', async () => {
    known.value = '5001:6001';
    const calls = fakeShiprocket(happy({ 'GET /orders/show/5001': () => json({ data: { shipments: {} } }) }));
    const out = await new ShiprocketAdapter('api-k@example.com', 'pw', 'https://sr-k.test').book(request({ details: details({ pickupHubId: 'NX-hub' }) }));
    expect(out.awb).toBe('SR123456789');
    expect(calls.find((c) => c.path === '/courier/assign/awb')!.body).toEqual({ shipment_id: '6001', courier_id: '10' });
  });

  it('the pickup request failing does not fail the booking', async () => {
    fakeShiprocket(happy({ 'POST /courier/generate/pickup': () => json({ message: 'Pickup already scheduled' }, 422) }));
    const out = await new ShiprocketAdapter('api-l@example.com', 'pw', 'https://sr-l.test').book(request({ details: details({ pickupHubId: 'NX-hub' }) }));
    expect(out.awb).toBe('SR123456789');
  });

  it('error messages shown to a seller never name Shiprocket', async () => {
    fakeShiprocket(happy({ 'POST /orders/create/adhoc': () => json({ message: 'Shiprocket: Wrong pincode', errors: { billing_pincode: ['The billing pincode is invalid.'] } }, 422) }));
    const err = await new ShiprocketAdapter('api-m@example.com', 'pw', 'https://sr-m.test').book(request({ details: details({ pickupHubId: 'NX-hub' }) })).catch((e) => e);
    expect(err.statusCode).toBe(422); expect(err.message).not.toMatch(/shiprocket/i); expect(err.message).toMatch(/pincode/i);
  });
  it('a bad API user login is a readable 502, not a crash', async () => {
    fakeShiprocket({ 'POST /auth/login': () => json({ message: 'Invalid email or password' }, 403) });
    await expect(new ShiprocketAdapter('api-n@example.com', 'bad', 'https://sr-n.test').book(request({ details: details({ pickupHubId: 'NX-hub' }) }))).rejects.toMatchObject({ statusCode: 502 });
  });
});

describe('Shiprocket adapter: cancel, balance, services, tracking', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('cancel posts the ORDER id; "already cancelled" is done, "not found" is NOT', async () => {
    const calls = fakeShiprocket(happy({ 'POST /orders/cancel': () => json({ message: 'Order cancelled successfully' }) }));
    const a = new ShiprocketAdapter('api-o@example.com', 'pw', 'https://sr-o.test');
    await a.cancel('5001');
    expect(calls.find((c) => c.path === '/orders/cancel')!.body).toEqual({ ids: [5001] });
    fakeShiprocket(happy({ 'POST /orders/cancel': () => json({ message: 'Order already cancelled' }, 422) }));
    await expect(new ShiprocketAdapter('api-p@example.com', 'pw', 'https://sr-p.test').cancel('5001')).resolves.toBeUndefined();
    fakeShiprocket(happy({ 'POST /orders/cancel': () => json({ message: 'Order not found' }, 404) }));
    await expect(new ShiprocketAdapter('api-q@example.com', 'pw', 'https://sr-q.test').cancel('5001')).rejects.toMatchObject({ statusCode: 422 });
  });

  it('reads the wallet balance, however it is wrapped; unknown when absent', async () => {
    fakeShiprocket(happy({ 'GET /account/details/wallet-balance': () => json({ data: { balance_amount: '1250.50' } }) }));
    expect(await new ShiprocketAdapter('api-r@example.com', 'pw', 'https://sr-r.test').balance()).toBe(1250.5);
    fakeShiprocket(happy({ 'GET /account/details/wallet-balance': () => json({ data: { balance_amount: -300 } }) }));
    expect(await new ShiprocketAdapter('api-s@example.com', 'pw', 'https://sr-s.test').balance()).toBe(-300);
    fakeShiprocket(happy({ 'GET /account/details/wallet-balance': () => json({ data: {} }) }));
    expect(await new ShiprocketAdapter('api-t@example.com', 'pw', 'https://sr-t.test').balance()).toBeNull();
  });

  it('lists active domestic couriers from ONE courier-list call (no price-check sweep)', async () => {
    const calls = fakeShiprocket(happy({ 'GET /courier/courierListWithCounts': () => json({ courier_data: [
      { id: 43, name: 'Delhivery Surface', status: 0, mode: 0, service_type: 1, is_hyperlocal: 0 },
      { id: 10, name: 'Delhivery Air', status: 0, mode: 1, service_type: 1, is_hyperlocal: 0 },
      { id: 10, name: 'Delhivery Air', status: 0, mode: 1, service_type: 1, is_hyperlocal: 0 },
      { id: 1, name: 'Blue Dart Air', status: 1, mode: 1, service_type: 1, is_hyperlocal: 0 },
      { id: 14, name: 'Ecom Express Surface', status: 0, mode: 0, service_type: 1, is_hyperlocal: 0 },
      { id: 381, name: 'SRX Premium', status: 0, mode: 1, service_type: 0, is_hyperlocal: 0 },
      { id: 8, name: 'Delhivery Reverse Surface', status: 0, mode: 0, service_type: 2, is_hyperlocal: 0 },
      { id: 900, name: 'Quick Bike', status: 0, mode: 0, service_type: 3, is_hyperlocal: 1 },
    ] }) }));
    const list = await new ShiprocketAdapter('api-u@example.com', 'pw', 'https://sr-u.test').listServices();
    expect(list).toEqual([{ id: '10', name: 'Delhivery Air', type: 'air' }, { id: '43', name: 'Delhivery Surface', type: 'surface' }]);
    expect(calls.filter((c) => c.path.startsWith('/courier/')).map((c) => c.path)).toEqual(['/courier/courierListWithCounts']);
  });

  it('asks for tracking per AWB', async () => {
    const calls = fakeShiprocket(happy({ 'GET /courier/track/awb/SR1': () => json({ tracking_data: { shipment_status: 6 } }) }));
    const out = await new ShiprocketAdapter('api-v@example.com', 'pw', 'https://sr-v.test').trackAwb('SR1');
    expect(out).toEqual({ tracking_data: { shipment_status: 6 } });
    expect(calls.some((c) => c.path === '/courier/track/awb/SR1')).toBe(true);
  });
});

describe('Shiprocket tracking poll: a fleet bigger than one round is still covered (TRK-001)', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('rotates through every live AWB: nothing is left out for ever, nothing is asked twice in one round', async () => {
    const { shiprocket } = await import('../../../src/couriers/aggregators/shiprocket/index.js');
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/auth/login')) return json({ token: 'tok' });
      const m = url.pathname.match(/\/courier\/track\/awb\/(.+)$/); if (m) asked.push(decodeURIComponent(m[1]));
      return json({ tracking_data: { track_status: 0 } });
    }));
    const wanted = new Set(Array.from({ length: 450 }, (_, i) => `AWB${String(i).padStart(4, '0')}`));
    const creds = { email: 'poll@example.com', password: 'pw', baseUrl: 'https://sr-poll.test' };
    const perRound: string[][] = [];
    for (let round = 0; round < 3; round++) { asked.length = 0; await shiprocket.poll!(creds, wanted); perRound.push([...asked]); }
    expect(perRound[0]).toHaveLength(200);
    expect(new Set(perRound[0]).size).toBe(200); // no AWB twice in one round
    expect(new Set(perRound.flat()).size).toBe(450); // three rounds cover all 450
  });
  it('nothing to ask about is no work and no network call', async () => {
    const { shiprocket } = await import('../../../src/couriers/aggregators/shiprocket/index.js');
    const f = vi.fn(); vi.stubGlobal('fetch', f);
    expect(await shiprocket.poll!({ email: 'a@b.co', password: 'x' }, new Set())).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });
});
