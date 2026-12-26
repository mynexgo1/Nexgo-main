-- Repairs orders the old code split into parts (##VC1252, COD Rs 350 -> S1 + S2 + S3 at Rs 117): the original comes back to Ready to ship with its full COD,
-- products, box and storefront link, and parts that were never booked are cancelled.
-- Only for splits since the incident (2026-12-18, India date), and only when ALL of this holds, so that nothing can ship twice:
--   every part is found, none has a live shipment or an open courier booking, the original was never shipped, and no live clone (-C1 ...) or re-upload exists.
-- SQL cannot cancel a booking at the courier: a split with a live AWB is left as it is and reported. Cancel its parcels in Track, then clone the original.
DO $$
DECLARE s record; parts uuid[]; live text;
BEGIN
  FOR s IN
    SELECT o.id, o.seller_id, o.order_number, a.at, a.numbers
      FROM (SELECT DISTINCT ON (target_id) target_id, created_at AS at, ARRAY(SELECT jsonb_array_elements_text(metadata->'parts')) AS numbers
              FROM audit_events WHERE action = 'order.split' AND created_at >= timestamptz '2026-12-18 00:00+05:30' ORDER BY target_id, created_at DESC) a
      JOIN orders o ON o.id::text = a.target_id
     WHERE o.state = 'cancelled'
     ORDER BY a.at FOR UPDATE OF o
  LOOP
    parts := ARRAY(SELECT p.id FROM orders p WHERE p.seller_id = s.seller_id AND p.order_number = ANY (s.numbers) AND p.notes LIKE 'Part %' FOR UPDATE);
    SELECT string_agg(sh.awb, ', ' ORDER BY sh.awb) INTO live FROM shipments sh WHERE sh.order_id = ANY (parts) AND sh.state <> 'cancelled';

    IF live IS NOT NULL THEN
      RAISE NOTICE 'Split order % NOT restored: live parcels %', s.order_number, live;
    ELSIF cardinality(parts) <> cardinality(s.numbers)
       OR EXISTS (SELECT 1 FROM booking_attempts b WHERE b.order_id = ANY (parts || s.id) AND b.state NOT IN ('recorded', 'refused', 'cancelled'))
       OR EXISTS (SELECT 1 FROM shipments sh WHERE sh.order_id = s.id)
       OR s.order_number LIKE '%-CXL-%'
       OR EXISTS (SELECT 1 FROM orders c WHERE c.seller_id = s.seller_id AND starts_with(c.order_number, s.order_number || '-C') AND c.state <> 'cancelled') THEN
      RAISE NOTICE 'Split order % NOT restored: already cloned, re-uploaded or still being booked', s.order_number;
    ELSE
      UPDATE orders SET state = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = ANY (parts) AND state <> 'cancelled';
      UPDATE orders SET state = 'ready_to_ship', cancelled_at = NULL, notes = NULLIF(regexp_replace(notes, '( \| )?Split into .*$', ''), ''), updated_at = now() WHERE id = s.id;
      INSERT INTO audit_events (seller_id, action, target_type, target_id, request_id, metadata)
        VALUES (s.seller_id, 'order.split_undone', 'order', s.id::text, 'migration-0096', jsonb_build_object('parts', s.numbers));
      RAISE NOTICE 'Split order % restored to Ready to ship', s.order_number;
    END IF;
  END LOOP;
END $$;
