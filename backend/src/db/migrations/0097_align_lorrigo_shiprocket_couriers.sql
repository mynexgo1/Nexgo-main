-- Courier lists brought in line with what Lorrigo and Shiprocket offer today (read live, read only, 2026-12-21).

-- 1. A courier copy without a courier id cannot book ("Not set up for booking yet"). "Xpressbees 250gm Surface" exists twice on Shiprocket: 0086 with
--    id 15046 and 0087 without one (0090 could not fill it because the other copy already had it), and sellers were given the copy without the id.
--    Every such copy gets the id of its same-name copy on the same aggregator, so what the admin assigned is bookable and the sellers keep it.
UPDATE courier_services dead SET external_service_id = good.external_service_id
FROM courier_providers dp, (
  SELECT DISTINCT ON (gp.aggregator, lower(trim(g.display_name))) gp.aggregator, lower(trim(g.display_name)) AS name, g.external_service_id
  FROM courier_services g JOIN courier_providers gp ON gp.id = g.provider_id
  WHERE g.external_service_id IS NOT NULL AND g.is_active AND gp.aggregator IS NOT NULL
  ORDER BY gp.aggregator, lower(trim(g.display_name)), g.created_at) good
WHERE dp.id = dead.provider_id AND dead.external_service_id IS NULL AND dp.aggregator = good.aggregator AND lower(trim(dead.display_name)) = good.name;

-- Shiprocket's id for Xpressbees 250gm Surface is 15046 (sent by Shiprocket, on the live courier list): set it even when no copy carried it.
UPDATE courier_services cs SET external_service_id = '15046' FROM courier_providers p
WHERE p.id = cs.provider_id AND p.aggregator = 'shiprocket' AND cs.external_service_id IS NULL AND lower(trim(cs.display_name)) = 'xpressbees 250gm surface';

-- 2. Lorrigo: GET /couriers lists 9 active forward couriers. Add the ones NEXGO lacks (an admin still assigns them and sets the prices).
INSERT INTO courier_providers (code, name, integration_state, supports_cod, supports_reverse, aggregator)
VALUES ('amazon-lorrigo', 'Amazon', 'live', true, false, 'lorrigo'), ('delhivery-lorrigo', 'Delhivery', 'live', true, false, 'lorrigo'),
       ('ekart-lorrigo', 'Ekart', 'live', true, false, 'lorrigo'), ('shadowfax-lorrigo', 'Shadowfax', 'live', true, false, 'lorrigo'),
       ('xpressbees-lorrigo', 'Xpressbees', 'live', true, false, 'lorrigo')
ON CONFLICT (code) DO NOTHING;
INSERT INTO courier_services (provider_id, code, display_name, service_type, service_provider, external_service_id)
SELECT p.id, v.code, v.name, v.mode, 'Lorrigo', v.ext
FROM (VALUES
  ('amazon-lorrigo', 'amazon-surface-0-25-kg-spl', 'Amazon Surface 0.25 kg spl', 'surface', 'cme2svzmn013cog5609013n45'),
  ('amazon-lorrigo', 'amazon-surface-0-5-kg', 'Amazon surface 0.5 kg', 'surface', 'cmrw1n9cl00kdnegvku9tpfwy'),
  ('delhivery-lorrigo', 'delhivery-250-gms', 'Delhivery 250 gms', 'surface', 'cmrkpryqw0s4aneruiaqwucpn'),
  ('delhivery-lorrigo', 'delhivery-express-0-5-kg', 'Delhivery Express 0.5 kg', 'express', 'cme8lu44m0065jso4dxsc389c'),
  ('delhivery-lorrigo', 'delhivery-spcl-500-gm', 'Delhivery Spcl 500 gm', 'surface', 'cmrj2u4xf09oanez0444kap9l'),
  ('ekart-lorrigo', 'ekart-surface-0-5-kg', 'Ekart surface 0.5 kg', 'surface', 'cme2svwnj011yog561vgipnkb'),
  ('shadowfax-lorrigo', 'shadowfax-dr', 'Shadowfax DR', 'surface', 'cmuo9g9qh0001jmp18pl2z5u7'),
  ('xpressbees-lorrigo', 'xpressbees-surface-0-25-kg-spl', 'Xpressbees Surface 0.25 kg spl', 'surface', 'cme2svzig013aog569435rk3p'),
  ('xpressbees-lorrigo', 'xpressbees-surface-0-5-kg', 'Xpressbees surface 0.5 kg', 'surface', 'cme2svwj8011wog565ckt3p8q')
) AS v(provider_code, code, name, mode, ext)
JOIN courier_providers p ON p.code = v.provider_code AND p.aggregator = 'lorrigo'
WHERE NOT EXISTS (SELECT 1 FROM courier_services s JOIN courier_providers sp ON sp.id = s.provider_id WHERE sp.aggregator = 'lorrigo' AND s.external_service_id = v.ext)
ON CONFLICT (provider_id, code) DO UPDATE SET external_service_id = EXCLUDED.external_service_id, is_active = true;

-- Lorrigo no longer offers "Ekart 0.5 Kg flat" (id cmu8bdxi50050ne5r18oog1x5): every booking on it is refused. Its current Ekart is "Ekart surface 0.5 kg".
UPDATE courier_services cs SET is_active = false FROM courier_providers p
WHERE p.id = cs.provider_id AND p.aggregator = 'lorrigo' AND cs.external_service_id = 'cmu8bdxi50050ne5r18oog1x5' AND cs.is_active;

-- 3. Shiprocket: switched off on the account (courier list status 1), so every booking on them is refused.
UPDATE courier_services cs SET is_active = false FROM courier_providers p
WHERE p.id = cs.provider_id AND p.aggregator = 'shiprocket' AND cs.external_service_id IN ('1', '55', '604', '389') AND cs.is_active;
