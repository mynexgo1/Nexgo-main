-- Repair (2026-12-28): Shadowfax's "recd_at_rev_hub" ("item received at the pickup-side hub", the first stop after pickup) was mapped to RTO,
-- so picked Shadowfax parcels were marked RTO, billed the return freight and given their COD fee back. The mapping is fixed in code
-- (couriers/aggregators/shadowfax/index.ts); this puts the parcels back in transit and reverses the money with correcting entries
-- (the wallet is append-only). The next tracking poll / callback moves each parcel on to its real state (out for delivery, delivered, a real RTO).
--
-- Only Shadowfax parcels that show no sign of a real return are touched: no NDR case (a real RTO follows failed deliveries or a seller's
-- RTO request) and no Shadowfax rto / rts status ever recorded, and the return is not already delivered back to the seller.
CREATE TEMP TABLE sfx_wrong_rto AS
SELECT s.id, s.seller_id, s.awb, s.rto_initiated_at
  FROM shipments s JOIN courier_providers cp ON cp.id = s.provider_id
 WHERE cp.aggregator IN ('shadowfax-surface', 'shadowfax-brand')
   AND s.state = 'rto' AND COALESCE(s.rto_status, '') <> 'delivered'
   AND NOT EXISTS (SELECT 1 FROM ndr_cases n WHERE n.shipment_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM shipment_events e WHERE e.shipment_id = s.id AND e.source_event_id ~ '^status:(rto|rts)');

UPDATE shipments s
   SET state = 'in_transit', rto_status = NULL, rto_initiated_at = NULL, rto_delivered_at = NULL,
       pickup_completed_at = COALESCE(s.pickup_completed_at, w.rto_initiated_at, now()), updated_at = now()
  FROM sfx_wrong_rto w WHERE s.id = w.id;

-- The timeline: those scans were in-transit scans.
UPDATE shipment_events e SET state = 'in_transit' FROM sfx_wrong_rto w WHERE e.shipment_id = w.id AND e.state = 'rto';

-- Give back the RTO freight (+ GST) that was debited ...
INSERT INTO wallet_entries (seller_id, entry_type, amount_paise, gst_paise, reference_type, reference_id, idempotency_key, description)
SELECT we.seller_id, 'credit', we.amount_paise, we.gst_paise, 'shipment_rto', we.reference_id, 'rto-charge-undo:' || w.id,
       'RTO charge reversed for ' || w.awb || ' (the parcel was in transit, not returning)'
  FROM sfx_wrong_rto w JOIN wallet_entries we ON we.seller_id = w.seller_id AND we.idempotency_key = 'rto-charge:' || w.id
ON CONFLICT (seller_id, idempotency_key) DO NOTHING;

-- ... and take back the COD fee that was credited for the RTO (the parcel can still be delivered and the cash collected).
INSERT INTO wallet_entries (seller_id, entry_type, amount_paise, gst_paise, reference_type, reference_id, idempotency_key, description)
SELECT we.seller_id, 'debit', we.amount_paise, we.gst_paise, 'shipment_rto_cod', we.reference_id, 'rto-cod-reversal-undo:' || w.id,
       'COD charges re-applied for ' || w.awb || ' (the parcel was in transit, not returning)'
  FROM sfx_wrong_rto w JOIN wallet_entries we ON we.seller_id = w.seller_id AND we.idempotency_key = 'rto-cod-reversal:' || w.id
ON CONFLICT (seller_id, idempotency_key) DO NOTHING;

DO $$ BEGIN RAISE NOTICE 'Shadowfax wrong-RTO repair: % parcels moved back to in transit', (SELECT count(*) FROM sfx_wrong_rto); END $$;
DROP TABLE sfx_wrong_rto;
