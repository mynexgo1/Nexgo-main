-- Shopify sends no box size and often no weight, so every imported Shopify order sat in Track > Needs fixing. New imports get a 10 x 10 x 5 cm box
-- and 250 g when Shopify has no weight (lib/shopify.ts); this gives the same defaults to Shopify orders already waiting for a courier, filling only
-- what is missing. Orders with a wrong phone, address or pincode still need fixing.
UPDATE orders o SET package_length_mm = COALESCE(NULLIF(o.package_length_mm, 0), 100), package_width_mm = COALESCE(NULLIF(o.package_width_mm, 0), 100),
  package_height_mm = COALESCE(NULLIF(o.package_height_mm, 0), 50),
  volumetric_weight_g = CEIL(COALESCE(NULLIF(o.package_length_mm, 0), 100)::numeric * COALESCE(NULLIF(o.package_width_mm, 0), 100) * COALESCE(NULLIF(o.package_height_mm, 0), 50) / 5000)::int,
  total_weight_g = CASE WHEN COALESCE(o.total_weight_g, 0) > 0 THEN o.total_weight_g ELSE 250 END, updated_at = now()
WHERE o.channel = 'shopify' AND o.state IN ('new', 'ready_to_ship')
  AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id)
  AND (COALESCE(o.package_length_mm, 0) = 0 OR COALESCE(o.package_width_mm, 0) = 0 OR COALESCE(o.package_height_mm, 0) = 0 OR COALESCE(o.total_weight_g, 0) = 0);

-- Lorrigo no longer offers "Ekart 0.5 Kg flat" (id cmu8bdxi50050ne5r18oog1x5 is gone from GET /couriers, read 2026-12-21): every booking on it
-- is refused. Switch it off so it is not offered; Lorrigo's current Ekart product is "Ekart surface 0.5 kg".
UPDATE courier_services cs SET is_active = false FROM courier_providers p
WHERE p.id = cs.provider_id AND p.aggregator = 'lorrigo' AND cs.external_service_id = 'cmu8bdxi50050ne5r18oog1x5' AND cs.is_active;
