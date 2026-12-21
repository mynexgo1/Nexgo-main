-- An aggregator courier with no courier id cannot book ("Not set up for booking yet"). Migration 0087 added "Xpressbees 250gm Surface" on Shiprocket
-- without an id; 0086 already had the same courier with id 15046, so 0090 could not fill the id and sellers were given the copy that cannot book.
-- For every such pair (same aggregator, same name, one copy without an id, one active copy with an id): the sellers' access and rate card prices move
-- to the copy that books, and the copy without an id is switched off so it can no longer be picked. Prices already on the bookable copy are kept.
DO $$
DECLARE pair record; moved int;
BEGIN
  FOR pair IN
    SELECT DISTINCT ON (dead.id) dead.id AS dead_id, good.id AS good_id, dead.display_name
    FROM courier_services dead
    JOIN courier_providers dp ON dp.id = dead.provider_id AND dp.aggregator IS NOT NULL
    JOIN courier_services good ON good.id <> dead.id AND good.is_active AND good.external_service_id IS NOT NULL
      AND lower(trim(good.display_name)) = lower(trim(dead.display_name))
    JOIN courier_providers gp ON gp.id = good.provider_id AND gp.aggregator = dp.aggregator
    WHERE dead.external_service_id IS NULL AND dead.is_active
    ORDER BY dead.id, good.created_at
  LOOP
    INSERT INTO seller_courier_access (seller_id, service_id, account_mode, state, cod_enabled, auto_assign_eligible)
    SELECT seller_id, pair.good_id, account_mode, state, cod_enabled, auto_assign_eligible FROM seller_courier_access WHERE service_id = pair.dead_id
    ON CONFLICT (seller_id, service_id) DO UPDATE SET state = CASE WHEN EXCLUDED.state = 'enabled' THEN 'enabled' ELSE seller_courier_access.state END,
      cod_enabled = seller_courier_access.cod_enabled OR EXCLUDED.cod_enabled;
    UPDATE rate_card_rates r SET service_id = pair.good_id
    WHERE r.service_id = pair.dead_id
      AND NOT EXISTS (SELECT 1 FROM rate_card_rates x WHERE x.rate_card_id = r.rate_card_id AND x.service_id = pair.good_id AND x.zone_code = r.zone_code AND x.min_weight_g = r.min_weight_g);
    GET DIAGNOSTICS moved = ROW_COUNT;
    UPDATE seller_courier_access SET state = 'disabled' WHERE service_id = pair.dead_id;
    UPDATE courier_services SET is_active = false WHERE id = pair.dead_id;
    RAISE NOTICE 'Merged "%" (no courier id) into its bookable copy: % rate rows moved', pair.display_name, moved;
  END LOOP;
END $$;
