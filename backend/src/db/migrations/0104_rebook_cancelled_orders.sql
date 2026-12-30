-- Cancelling a booking before pickup gives the order back to Track > Ready to ship, where it can be booked again.
-- true = this cancelled shipment no longer holds its order: the order is listed and booked on its own again. Shipments cancelled earlier keep their order (Cancelled tab).
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS order_released boolean NOT NULL DEFAULT false;

-- One order can now have several shipments over time, but still only one that holds it.
CREATE UNIQUE INDEX IF NOT EXISTS shipments_one_per_order ON shipments (seller_id, order_id) WHERE NOT order_released;
CREATE INDEX IF NOT EXISTS shipments_released_order ON shipments (order_id) WHERE order_released;
ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_seller_id_order_id_key;

-- An unreleased first version of this change marked such shipments with cancelled_in_ready. Where it ran, those orders go back to Ready to ship too.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'shipments' AND column_name = 'cancelled_in_ready') THEN
    UPDATE orders o SET state = 'ready_to_ship', updated_at = now() FROM shipments s WHERE s.order_id = o.id AND s.state = 'cancelled' AND s.cancelled_in_ready AND o.state = 'cancelled';
    UPDATE shipments SET order_released = true WHERE state = 'cancelled' AND cancelled_in_ready;
    ALTER TABLE shipments DROP COLUMN cancelled_in_ready;
  END IF;
END $$;
