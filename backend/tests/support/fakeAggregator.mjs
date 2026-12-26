// A fake courier aggregator for end-to-end tests: speaks the few endpoints the Lorrigo adapter uses, with a fixed delay per call and switchable behaviour.
//   mode.nobalance   POST /shipments answers "Insufficient balance"; mode.balance is what GET /users/me reports (wallet_balance, rupees)
//   mode.maxInflight more calls than this at once answer HTTP 429 (Retry-After: 1)
//   mode.perSecond  more calls than this inside any one second answer HTTP 429 (no Retry-After); 0 = no limit
//   mode.listCap     the order list returns at most this many orders per page (the real list pages, and its hasMore cannot be trusted)
//   mode.fail502Once  the FIRST booking call and the FIRST rates call of every order answer HTTP 502 (a struggling aggregator), then work
//   mode.postAwb     POST /shipments carries the AWB and shipment id in its answer (false: they must be read back with GET /orders/:id)
//   mode.loseAnswer   POST /shipments BOOKS the parcel but the connection drops before the answer (the courier has it, the caller does not know)
//   mode.readsDown    every order / list read answers HTTP 500 (the caller cannot find out either)
//   mode.dropShip     POST /shipments answers HTTP 502 and books nothing
//   mode.cancelDown   cancel answers HTTP 500
//   mode.hideMs       an order is invisible to every read for this long after it was created (the courier's records lag behind its own booking)
//   mode.ndrDown      POST /ndr/action answers HTTP 500
// Every call is counted in `stats`, so a test can prove how many calls a booking really made.
import http from 'node:http';

const RUN = Date.now().toString(36).toUpperCase();
export function startFakeAggregator({ port = 4555, latencyMs = 300, courierIds = [] } = {}) {
  const mode = { perSecond: 0, balance: 1000, nobalance: false, maxInflight: 0, postAwb: true, listCap: 0, fail502Once: false, loseAnswer: false, readsDown: false, dropShip: false, cancelDown: false, hideMs: 0, ndrDown: false, latencyMs };
  const failedOnce = new Set(); // keys already answered with a 502
  const stats = { calls: {}, peak: 0, tooMany: 0, ordersCreated: 0, shipmentsBooked: 0, cancels: 0, duplicateOrderRefusals: 0, repeatShips: 0 };
  const orders = new Map(); // id -> { id, ref, shipment: null | { id, awb }, cancelled }
  const byRef = new Map();
  const hubs = new Map(); // facilityName -> { id, name }
  let inflight = 0; let seq = 0; const recent = [];

  const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve) => { let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } }); });
  const count = (key) => { stats.calls[key] = (stats.calls[key] || 0) + 1; };

  const server = http.createServer(async (req, res) => {
    inflight += 1; stats.peak = Math.max(stats.peak, inflight);
    try {
      const url = new URL(req.url, 'http://x'); const path = url.pathname; const method = req.method;
      const body = method === 'POST' ? await readBody(req) : {};
      if (mode.maxInflight && inflight > mode.maxInflight) { stats.tooMany += 1; return send(res, 429, { message: 'Too many requests' }, { 'retry-after': '1' }); }
      if (mode.perSecond) {
        const t = Date.now(); while (recent.length && t - recent[0] >= 1000) recent.shift();
        if (recent.length >= mode.perSecond) { stats.tooMany += 1; count('429 ' + method + ' ' + path.replace(/(ord|shp)_\d+/g, ':id')); return send(res, 429, { message: 'Too many requests' }); }
        recent.push(t);
      }
      await new Promise((r) => setTimeout(r, mode.latencyMs));
      if (method === 'GET' && path === '/users/me') { count('GET /users/me'); return send(res, 200, { is_active: true, wallet_balance: mode.balance }); }
      if (method === 'GET' && path === '/pickup-address') { count('GET /pickup-address'); return send(res, 200, { hubs: [...hubs.values()].map((h) => ({ id: h.id, name: h.name, is_active: true })), hasNextPage: false }); }
      if (method === 'POST' && path === '/pickup-address') {
        count('POST /pickup-address');
        if (hubs.has(body.facilityName)) return send(res, 400, { message: 'Pickup address already exists' });
        const h = { id: `hub_${++seq}`, name: body.facilityName }; hubs.set(h.name, h); return send(res, 200, { id: h.id });
      }
      if (method === 'POST' && path === '/orders') {
        count('POST /orders');
        if (byRef.has(body.orderId)) { stats.duplicateOrderRefusals += 1; return send(res, 400, { message: 'Order Id already exists. Please try with another Order Id.' }); }
        const id = `ord_${++seq}`; const o = { id, ref: body.orderId, shipment: null, cancelled: false, at: Date.now() }; orders.set(id, o); byRef.set(o.ref, o); stats.ordersCreated += 1;
        return send(res, 200, { id });
      }
      if (mode.readsDown && method === 'GET' && /^\/orders(\/|$)/.test(path)) { count('500 reads'); return send(res, 500, { message: 'Internal error' }); }
      if (method === 'GET' && path === '/orders') {
        count('GET /orders');
        // Like the real list: newest first, a page size that may be capped, and hasMore that is NOT reliable (always false); totalPages / total are.
        const size = Math.min(Number(url.searchParams.get('limit')) || 10, mode.listCap || 100); const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
        const all = [...orders.values()].filter((o) => Date.now() - o.at >= mode.hideMs).reverse().map((o) => ({ id: o.id, orderNumber: o.ref, shipment: o.shipment }));
        return send(res, 200, { orders: all.slice((page - 1) * size, page * size), total: all.length, page, limit: size, totalPages: Math.max(1, Math.ceil(all.length / size)), hasMore: false, nextCursor: null });
      }
      const one = path.match(/^\/orders\/([^/]+)$/);
      if (method === 'GET' && one) { count('GET /orders/:id'); const o = orders.get(one[1]); return o && Date.now() - o.at >= mode.hideMs ? send(res, 200, { id: o.id, orderNumber: o.ref, shipment: o.shipment }) : send(res, 404, { message: 'Not found' }); }
      const rates = path.match(/^\/shipments\/([^/]+)\/rates$/);
      if (method === 'GET' && rates && mode.fail502Once && !failedOnce.has('rates:' + rates[1])) { failedOnce.add('rates:' + rates[1]); count('502 rates'); return send(res, 502, { message: 'Bad gateway' }); }
      if (method === 'GET' && rates) { count('GET /shipments/:id/rates'); return send(res, 200, { rates: courierIds.map((id) => ({ id, total_price: 50 })) }); }
      if (method === 'POST' && path === '/shipments' && mode.fail502Once && !failedOnce.has('ship:' + body.order_id)) { failedOnce.add('ship:' + body.order_id); count('502 shipments'); return send(res, 502, { message: 'Bad gateway' }); }
      if (method === 'POST' && path === '/shipments') {
        count('POST /shipments');
        if (mode.nobalance) return send(res, 400, { message: 'Insufficient balance. Please recharge your wallet to continue.' });
        if (mode.dropShip) return send(res, 502, { message: 'Bad gateway' });
        const o = orders.get(body.order_id); if (!o) return send(res, 404, { message: 'Order not found' });
        if (o.shipment) stats.repeatShips += 1;
        if (!o.shipment) { o.courierId = body.courier_id; o.shipment = { id: `shp_${++seq}`, awb: `FK${RUN}${String(seq).padStart(6, "0")}` }; stats.shipmentsBooked += 1; }
        if (mode.loseAnswer) { count('lost answers'); req.socket.destroy(); return; }
        return send(res, 200, mode.postAwb ? { success: true, shipment: o.shipment } : { success: true });
      }
      if (method === 'POST' && path === '/ndr/action') { count('POST /ndr/action'); if (mode.ndrDown) return send(res, 500, { message: 'Internal error' }); stats.ndrActions = (stats.ndrActions || 0) + 1; return send(res, 200, { success: true }); }
      const shipOne = path.match(/^\/shipments\/(shp_[^/]+)$/);
      if (method === 'GET' && shipOne) { count('GET /shipments/:id'); return send(res, 200, { id: shipOne[1], routing_code: 'BOM/DEL' }); }
      const cancel = path.match(/^\/shipments\/([^/]+)\/cancel$/);
      if (method === 'POST' && cancel) { count('POST /shipments/:id/cancel'); if (mode.cancelDown) return send(res, 500, { message: 'Internal error' }); stats.cancels += 1; for (const o of orders.values()) if (o.shipment?.id === cancel[1]) o.cancelled = true; return send(res, 200, { success: true }); }
      send(res, 404, { message: 'Unknown endpoint ' + method + ' ' + path });
    } catch (e) { send(res, 500, { message: String(e) }); } finally { inflight -= 1; }
  });
  server.listen(port);
  return { server, mode, stats, orders, close: () => server.close() };
}
