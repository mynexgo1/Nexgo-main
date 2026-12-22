// Signed charges for one seller ($1). Weight debits reference the dispute instead
// of the shipment. Null GST distinguishes legacy transactions from taxed ones.
export const parcelChargesSql = `
  SELECT shipment_id,
    SUM(base) FILTER (WHERE kind IN ('shipment','shipment_cancel')) AS booking,
    SUM(base) FILTER (WHERE kind='shipment_rto') AS rto,
    -SUM(base) FILTER (WHERE kind='shipment_rto_cod') AS reversal,
    SUM(base) FILTER (WHERE kind='weight_dispute') AS extra,
    SUM(tax) AS gst,
    SUM(tax) FILTER (WHERE kind='shipment_rto') AS rto_tax
  FROM (
    SELECT COALESCE(d.shipment_id::text, w.reference_id) AS shipment_id, w.reference_type AS kind,
      (w.amount_paise - COALESCE(w.gst_paise,0)) * CASE WHEN w.entry_type='debit' THEN 1 ELSE -1 END AS base,
      w.gst_paise * CASE WHEN w.entry_type='debit' THEN 1 ELSE -1 END AS tax
    FROM wallet_entries w
    LEFT JOIN weight_disputes d ON w.reference_type='weight_dispute' AND d.seller_id=w.seller_id AND d.id::text=w.reference_id
    WHERE w.seller_id=$1 AND w.entry_type IN ('debit','credit')
      AND w.reference_type IN ('shipment','shipment_cancel','shipment_rto','shipment_rto_cod','weight_dispute')
  ) entries GROUP BY shipment_id`;

// Older imported shipments can have a price but no booking entry.
export const bookingBaseSql = `COALESCE(g.booking, CASE WHEN s.state='cancelled' THEN 0 ELSE s.shipping_charge_paise END)`;
export const parcelBaseSql = `(${bookingBaseSql} + COALESCE(g.extra,0) + COALESCE(g.rto,0) - COALESCE(g.reversal,0))`;
