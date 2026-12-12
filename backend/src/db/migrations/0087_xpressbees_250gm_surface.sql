-- "Xpressbees 250gm Surface" is on the platform's Shiprocket rate card (Diamond plan, read in the dashboard on 2026-12-05) but not in
-- Shiprocket's courier list, so there is no courier id for it yet. It was the only rate card courier missing from NEXGO.
-- Listed so an admin can see it and set rates. external_service_id stays NULL until Shiprocket gives the id: until then a booking with it
-- is refused ("not mapped") before anything is sent to Shiprocket. Set the id with a later migration. Re-running is safe.
INSERT INTO courier_services (provider_id, code, display_name, service_type, service_provider)
SELECT p.id, 'xpressbees-250gm-surface', 'Xpressbees 250gm Surface', 'surface', 'Shiprocket'
FROM courier_providers p
WHERE p.code = 'xpressbees-shiprocket' AND p.aggregator = 'shiprocket'
ON CONFLICT (provider_id, code) DO NOTHING;
