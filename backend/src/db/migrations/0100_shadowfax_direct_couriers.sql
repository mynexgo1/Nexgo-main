-- Shadowfax booked directly, two accounts (each its own API token, set in .env or Admin > Integrations):
--   shadowfax-surface = "NEXGO Surface" (zone-wise rates), shadowfax-brand = "NEXGO Brand" (flat rate).
-- One courier service per account. external_service_id is Shadowfax's order_service, the only two the docs name: "Surface" for the Surface
-- account, "Regular" for the Brand account. Booking checks it against the pincode's services (which Shadowfax may call Surface_Mkt / Marketplace);
-- an admin can change it on Admin > Couriers > Courier ID without a deploy.
-- The Shadowfax services that come through Lorrigo and Shiprocket are separate rows and stay as they are.
-- Sellers see nothing until an admin assigns these couriers and publishes a rate card (Assign courier & rates).
INSERT INTO courier_aggregators (code, label) VALUES ('shadowfax-surface', 'Shadowfax Surface'), ('shadowfax-brand', 'Shadowfax Brand')
ON CONFLICT (code) DO NOTHING;

INSERT INTO courier_providers (code, name, integration_state, supports_cod, supports_reverse, aggregator)
VALUES ('shadowfax-surface-direct', 'Shadowfax Surface', 'live', true, false, 'shadowfax-surface'),
       ('shadowfax-brand-direct', 'Shadowfax Brand', 'live', true, false, 'shadowfax-brand')
ON CONFLICT (code) DO NOTHING;

INSERT INTO courier_services (provider_id, code, display_name, service_type, service_provider, external_service_id)
SELECT p.id, v.code, v.name, 'surface', 'Shadowfax', v.order_service
FROM (VALUES ('shadowfax-surface-direct', 'shadowfax-surface-zone', 'Shadowfax Surface (zone rates)', 'Surface'),
             ('shadowfax-brand-direct', 'shadowfax-brand-flat', 'Shadowfax Brand (flat rate)', 'Regular')) AS v(provider_code, code, name, order_service)
JOIN courier_providers p ON p.code = v.provider_code
ON CONFLICT (provider_id, code) DO NOTHING;
