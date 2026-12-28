import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../../../config.js';
import { ShadowfaxAdapter } from '../../shadowfax.js';
import { parseTime } from '../shiprocket/index.js';
import type { Mapped } from '../../../lib/trackingIngest.js';
import type { AggregatorPlugin, NormalizedEvent, NormalizedUpdate } from '../types.js';

// Shadowfax status ids (developer.shadowfax.in, order lifecycle) in NEXGO's vocabulary. A failed pickup keeps its state but is shown as a
// PICKUP_EXCEPTION (Track and the notification read that label); a customer cancellation is reported as unmapped CANCELLED_BY_CUSTOMER, which
// sets courier_cancelled_at (the refund still goes through NEXGO's own cancel, once).
// recd_at_rev_hub is "received at the PICKUP-side hub" (first mile after pickup), NOT a return: mapping it to RTO sent every picked parcel to RTO (fixed 2026-12-28, data repaired by migration 0102).
const MAP: Record<string, Mapped> = {
  picked: { state: 'in_transit' }, received_from_client_warehouse: { state: 'in_transit' }, recd_at_rev_hub: { state: 'in_transit' }, recd_at_fwd_hub: { state: 'in_transit' }, recd_at_fwd_dc: { state: 'in_transit' },
  assigned_for_delivery: { state: 'in_transit' }, pincode_updated: { state: 'in_transit' }, ewb_on_hold: { state: 'in_transit' },
  ofd: { state: 'out_for_delivery' }, delivered: { state: 'delivered' }, partially_delivered: { state: 'delivered' },
  cid: { state: 'ndr' }, nc: { state: 'ndr' }, na: { state: 'ndr' }, on_hold: { state: 'ndr' },
  rto: { state: 'rto' }, rts: { state: 'rto' }, rts_in_process: { state: 'rto', rto: 'in_transit' },
  rto_nd: { state: 'rto', rto: 'in_transit' }, rts_nd: { state: 'rto', rto: 'in_transit' }, rto_d: { state: 'rto', rto: 'delivered' }, rts_d: { state: 'rto', rto: 'delivered' },
  lost: { state: 'lost' },
};
const PICKUP_FAILED = new Set(['qc_failed', 'seller_initiated_delay', 'seller_not_contactable', 'pickup_not_attempted', 'pickup_on_hold']);
// Booked / waiting for pickup (already recorded by the booking) and a retry the seller asked for (the parcel stays NDR until the next scan).
const IGNORED = new Set(['new', 'assigned_for_pickup', 'assigned_for_seller_pickup', 'ofp', 'pending_inscan', 'reopen_ndr']);

const key = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
export const mapStatus = (s: unknown): Mapped | undefined => MAP[key(s)];
const safeEqual = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

type Scan = { created?: string; event_timestamp?: string; location?: string; current_location?: string; status_id?: string; event?: string; status?: string; remarks?: string; comments?: string };

/** One parcel's news (a callback, or one item of the bulk tracking answer) as a normalised update. */
export function toUpdate(item: Record<string, unknown>): NormalizedUpdate | null {
  const awb = String(item.awb_number ?? '').trim();
  if (!awb || awb.length > 64) return null;
  const details = (item.order_details ?? {}) as Record<string, unknown>;
  const scans: Scan[] = Array.isArray(item.tracking_details) ? item.tracking_details as Scan[] : [item as Scan]; // a callback is one event
  const events: NormalizedEvent[] = scans
    .map((s) => ({ s, id: key(s.status_id ?? s.event), t: parseTime(s.created ?? s.event_timestamp) }))
    .filter((x) => MAP[x.id] && Number.isFinite(x.t)).sort((a, b) => a.t - b.t)
    .map((x) => ({ mapped: MAP[x.id], at: new Date(x.t).toISOString(), location: x.s.location ?? x.s.current_location ?? null, description: x.s.remarks || x.s.comments || x.s.status || x.id, eventId: createHash('sha1').update(`${awb}|${x.id}|${x.s.created ?? x.s.event_timestamp}`).digest('hex') }));
  const newest = [...scans].sort((a, b) => parseTime(a.created ?? a.event_timestamp) - parseTime(b.created ?? b.event_timestamp)).pop();
  const topId = key(item.event ?? item.status_id ?? details.status ?? newest?.status_id ?? newest?.event);
  const note = (newest?.remarks || newest?.comments || newest?.status || '').slice(0, 300) || null;
  const top = MAP[topId];
  const current: NormalizedEvent | undefined = top ? { mapped: top, at: new Date().toISOString(), location: [...events].reverse().find((e) => e.mapped.state === top.state)?.location ?? null, description: note ?? topId, eventId: `status:${topId}` } : undefined;
  const label = PICKUP_FAILED.has(topId) ? 'PICKUP_EXCEPTION' : topId.toUpperCase();
  const unmapped = topId && !top && !IGNORED.has(topId) && !PICKUP_FAILED.has(topId) ? topId.toUpperCase() : undefined;
  return { awb, raw: item, events, current, courierStatus: topId ? { label, note } : undefined, unmappedStatus: unmapped };
}

function items(body: unknown): Record<string, unknown>[] {
  const list = Array.isArray(body) ? body : body && typeof body === 'object' ? ((body as { data?: unknown }).data ?? body) : [];
  return (Array.isArray(list) ? list : [list]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object').slice(0, 100);
}

/** One plugin per Shadowfax account: each has its own token (and the admin gives it its own rate card). */
function shadowfaxAccount(id: string, label: string, env: () => { token?: string; webhookToken?: string }): AggregatorPlugin {
  const build = (c: Record<string, string>) => new ShadowfaxAdapter(id, c.token, c.baseUrl || 'https://dale.shadowfax.in/api');
  return {
    id, label,
    credentialFields: [
      { key: 'token', label: 'API token', secret: true, required: true, hint: `Shadowfax 360 > Resources: the production token of the "${label.replace('Shadowfax ', 'NEXGO ')}" account` },
      { key: 'webhookToken', label: 'Callback token', secret: true, required: true, hint: 'Any long random text. Save the same value as the Authorization header of the callback URL in Shadowfax 360' },
      { key: 'baseUrl', label: 'API base URL', secret: false, required: false, hint: 'Leave empty for https://dale.shadowfax.in/api' },
    ],
    capabilities: { listServices: false, serviceability: true, track: true, ndrAction: true, cancel: true },
    envCredentials: () => { const e = env(); return { token: e.token ?? '', webhookToken: e.webhookToken ?? '', baseUrl: config.SHADOWFAX_BASE_URL }; },
    create(credentials) {
      if (!credentials.token) throw Object.assign(new Error(`${label} is not configured on this server.`), { statusCode: 503, expose: true });
      return build(credentials);
    },
    async poll(credentials, wanted) {
      if (!wanted?.size || !credentials.token) return [];
      const adapter = build(credentials); const all = [...wanted].slice(0, 1000); const out: NormalizedUpdate[] = [];
      for (let i = 0; i < all.length; i += 50) {
        try { for (const it of items(await adapter.track(all.slice(i, i + 50)))) { const u = toUpdate(it); if (u) out.push(u); } }
        catch (e) { console.warn(`${id} tracking poll failed`, (e as Error).message); } // one failing slice must not stop the rest
      }
      return out;
    },
    webhook: {
      configured: (c) => !!c.webhookToken,
      // Shadowfax signs nothing: it sends the static Authorization header saved with the callback URL ("Token <x>", "Bearer <x>" or the bare value).
      verify: (headers, c) => {
        const auth = headers['authorization'];
        const given = typeof auth === 'string' ? auth.replace(/^(Token|Bearer)\s+/i, '').trim() : '';
        return !!c.webhookToken && !!given && safeEqual(given, c.webhookToken);
      },
      parse: (body) => items(body).map(toUpdate).filter((u): u is NormalizedUpdate => !!u),
    },
  };
}

export const shadowfaxSurface = shadowfaxAccount('shadowfax-surface', 'Shadowfax Surface', () => ({ token: config.SHADOWFAX_SURFACE_TOKEN, webhookToken: config.SHADOWFAX_SURFACE_WEBHOOK_TOKEN }));
export const shadowfaxBrand = shadowfaxAccount('shadowfax-brand', 'Shadowfax Brand', () => ({ token: config.SHADOWFAX_BRAND_TOKEN, webhookToken: config.SHADOWFAX_BRAND_WEBHOOK_TOKEN }));
