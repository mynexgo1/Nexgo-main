import { describe, expect, it } from 'vitest';
import { mapStatus, shadowfaxSurface, toUpdate } from '../../../src/couriers/aggregators/shadowfax/index.js';
import { reasonIn } from '../../../src/couriers/shadowfax.js';

describe('Shadowfax plugin', () => {
  it('a parcel at the pickup-side hub is in transit, never RTO; only rto / rts statuses are returns', () => {
    expect(mapStatus('recd_at_rev_hub')).toEqual({ state: 'in_transit' });
    const fwd = ['new', 'picked', 'received_from_client_warehouse', 'recd_at_rev_hub', 'recd_at_fwd_hub', 'recd_at_fwd_dc', 'assigned_for_delivery', 'ofd', 'delivered', 'cid', 'nc', 'na', 'on_hold', 'pincode_updated', 'ewb_on_hold', 'pending_inscan', 'lost'];
    for (const s of fwd) expect(mapStatus(s)?.state, s).not.toBe('rto');
    for (const s of ['rto', 'rts', 'rts_in_process', 'rto_nd', 'rts_nd', 'rto_d', 'rts_d']) expect(mapStatus(s)?.state, s).toBe('rto');
  });
  it('maps the lifecycle statuses', () => {
    expect(mapStatus('picked')?.state).toBe('in_transit');
    expect(mapStatus('ofd')?.state).toBe('out_for_delivery');
    expect(mapStatus('nc')?.state).toBe('ndr');
    expect(mapStatus('rto_d')).toEqual({ state: 'rto', rto: 'delivered' });
    expect(mapStatus('new')).toBeUndefined();
  });
  it('a callback is one event; a failed pickup is a PICKUP_EXCEPTION; a customer cancel is reported unmapped', () => {
    const u = toUpdate({ awb_number: 'SF1', event: 'delivered', status: 'Delivered', event_timestamp: '2026-12-25 12:00:00' })!;
    expect(u.events).toHaveLength(1); expect(u.current?.mapped.state).toBe('delivered');
    expect(u.events[0].at).toBe('2026-12-25T06:30:00.000Z'); // Indian time
    expect(toUpdate({ awb_number: 'SF2', event: 'qc_failed', comments: 'Damaged' })!.courierStatus).toEqual({ label: 'PICKUP_EXCEPTION', note: 'Damaged' });
    expect(toUpdate({ awb_number: 'SF3', event: 'cancelled_by_customer' })!.unmappedStatus).toBe('CANCELLED_BY_CUSTOMER');
    expect(toUpdate({ awb_number: 'SF4', event: 'assigned_for_pickup' })!.unmappedStatus).toBeUndefined();
  });
  it('bulk tracking history is ordered and its newest status is current', () => {
    const u = toUpdate({ awb_number: 'SF5', tracking_details: [{ created: '2026-12-25 10:00:00', status_id: 'ofd' }, { created: '2026-12-24 10:00:00', status_id: 'picked' }] })!;
    expect(u.events.map((e) => e.mapped.state)).toEqual(['in_transit', 'out_for_delivery']);
    expect(u.current?.mapped.state).toBe('out_for_delivery');
  });
  it('webhook accepts only the configured Authorization token', () => {
    const c = { webhookToken: 'sfxhook-sfxhook-sfxhook-1234' };
    expect(shadowfaxSurface.webhook!.verify({ authorization: 'Token sfxhook-sfxhook-sfxhook-1234' }, c, '')).toBe(true);
    expect(shadowfaxSurface.webhook!.verify({ authorization: 'sfxhook-sfxhook-sfxhook-1234' }, c, '')).toBe(true);
    expect(shadowfaxSurface.webhook!.verify({ authorization: 'Token wrong' }, c, '')).toBe(false);
    expect(shadowfaxSurface.webhook!.verify({}, c, '')).toBe(false);
  });
  it('reads the reason whatever shape errors take', () => {
    expect(reasonIn({ message: 'Failure', errors: 'Bad pincode' })).toBe('Bad pincode');
    expect(reasonIn({ message: 'Failure', errors: { pincode: ['invalid'] } })).toBe('pincode: invalid');
    expect(reasonIn('Insufficient wallet balance')).toBe('Insufficient wallet balance');
  });
});
