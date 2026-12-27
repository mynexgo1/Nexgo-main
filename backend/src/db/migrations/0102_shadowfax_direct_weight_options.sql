-- Shadowfax booked directly: four weight options per account instead of one courier each, so an admin can give every weight its own price.
-- All options of an account book with the same Shadowfax order_service (external_service_id, see 0100): the weight is NEXGO's own price product, Shadowfax
-- is told the parcel's real weight. The rate card sets the base weight and prices (Assign courier & rates); there is no weight cap, as for every other courier.
INSERT INTO courier_services (provider_id, code, display_name, service_type, service_provider, external_service_id)
SELECT p.id, a.prefix || w.code, a.name || ' - ' || w.label, 'surface', 'Shadowfax', a.order_service
FROM (VALUES ('shadowfax-surface-direct', 'shadowfax-surface-', 'Shadowfax Surface', 'Surface'),
             ('shadowfax-brand-direct', 'shadowfax-brand-', 'Shadowfax Brand', 'Surface')) AS a(provider_code, prefix, name, order_service)
CROSS JOIN (VALUES ('0-25-kg', '0.25 Kg'), ('0-5-kg', '0.5 Kg'), ('2-kg', '2 Kg'), ('5-kg', '5 Kg')) AS w(code, label)
JOIN courier_providers p ON p.code = a.provider_code
ON CONFLICT (provider_id, code) DO NOTHING;

-- The two couriers of 0100 are replaced. One that an admin already gave to a seller stays on, so nobody loses a courier in use.
UPDATE courier_services cs SET is_active = false FROM courier_providers p
WHERE p.id = cs.provider_id AND p.code IN ('shadowfax-surface-direct', 'shadowfax-brand-direct') AND cs.code IN ('shadowfax-surface-zone', 'shadowfax-brand-flat')
  AND NOT EXISTS (SELECT 1 FROM seller_courier_access sca WHERE sca.service_id = cs.id);

-- The Brand account books as "Surface" too (confirmed 2026-12-27; its pincode check never offers "Regular", so those bookings were refused).
-- Corrects the courier of 0100, and the weight options of a database that has the first version of this file.
UPDATE courier_services cs SET external_service_id = 'Surface' FROM courier_providers p
WHERE p.id = cs.provider_id AND p.code = 'shadowfax-brand-direct' AND cs.external_service_id = 'Regular';
