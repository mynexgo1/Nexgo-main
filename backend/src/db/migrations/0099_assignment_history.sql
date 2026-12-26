-- Track looks up the active assignment or latest completed attempt for each visible order.
CREATE INDEX IF NOT EXISTS assign_batch_items_history
  ON assign_batch_items (seller_id, order_id, finished_at DESC NULLS FIRST);
