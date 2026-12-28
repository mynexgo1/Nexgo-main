// A fake Shadowfax for end-to-end tests: serviceability, create order, cancel and bulk tracking, as the forward-logistics docs describe them.
//   mode.unserved   pincodes left out of the serviceability answer
//   mode.refuse     text: create answers HTTP 200 { message: "Failure", errors } (Shadowfax answers refusals with 200)
//   mode.tracking   { awb: tracking_details[] } returned by bulk_track
import http from 'node:http';

export function startFakeShadowfax({ port = 4777, tokens = ['sfx-test-token', 'sfx-brand-token'] } = {}) {
  const mode = { unserved: new Set(), refuse: '', tracking: {} };
  const stats = { calls: {}, bodies: [], orderTokens: [], cancels: [], updates: [] };
  const byRef = new Map(); let seq = 1000;
  const count = (k) => { stats.calls[k] = (stats.calls[k] || 0) + 1; };
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const read = (req) => new Promise((ok) => { let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { ok({}); } }); });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'); const path = url.pathname.replace(/^\/api/, ''); const key = `${req.method} ${path}`; count(key);
    const token = tokens.find((t) => req.headers.authorization === `Token ${t}`);
    if (!token) return send(res, 401, { message: 'Invalid token.' });
    if (key === 'GET /v1/clients/serviceability/') return send(res, 200, (url.searchParams.get('pincodes') || '').split(',').filter((p) => p && !mode.unserved.has(p)).map((p) => ({ code: Number(p), services: ['Large', 'Regular', 'Surface'] })));
    if (key === 'POST /v3/clients/orders/') {
      const b = await read(req); stats.bodies.push(b); stats.orderTokens.push(token);
      if (mode.refuse) return send(res, 200, { message: 'Failure', errors: mode.refuse });
      const ref = b.order_details?.client_order_id;
      if (byRef.has(ref)) return send(res, 200, { message: 'Failure', errors: 'Order with this client_order_id already exists', COID: ref, AWB: byRef.get(ref) });
      const awb = `SF${++seq}FAKE`; byRef.set(ref, awb);
      return send(res, 200, { message: 'Success', data: { awb_number: awb, status: 'new' } });
    }
    if (key === 'POST /v3/clients/orders/cancel/') { const b = await read(req); stats.cancels.push(b.request_id); return send(res, 200, { responseMsg: 'Cancelled', responseCode: 200 }); }
    if (key === 'POST /v3/clients/order_update/') { const b = await read(req); stats.updates.push(b); return send(res, 200, { message: 'Request accepted.' }); }
    if (key === 'POST /v4/clients/bulk_track/') { const b = await read(req); return send(res, 200, { message: 'Success', data: (b.awb_numbers || []).filter((a) => mode.tracking[a]).map((a) => ({ awb_number: a, tracking_details: mode.tracking[a] })) }); }
    return send(res, 404, { message: 'Not found' });
  });
  server.listen(port, '127.0.0.1');
  return { mode, stats, close: () => new Promise((r) => server.close(r)) };
}
