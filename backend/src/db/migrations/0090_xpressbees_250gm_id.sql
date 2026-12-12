-- Shiprocket now lists "Xpressbees 250gm Surface" for the API account (courier_company_id 15046, read live 2026-12-11; a 0.25 kg price check offers it).
-- Map it so it is offered to sellers and can book. Only fills a missing id; never overwrites one an admin set.
UPDATE courier_services cs SET external_service_id = '15046'
FROM courier_providers p
WHERE cs.provider_id = p.id AND p.aggregator = 'shiprocket' AND cs.code = 'xpressbees-250gm-surface'
  AND cs.external_service_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM courier_services o JOIN courier_providers op ON op.id = o.provider_id
                  WHERE op.aggregator = 'shiprocket' AND o.external_service_id = '15046' AND o.id <> cs.id);
