-- Rest of the weight billed as separate parcels on the two Shiprocket products that refuse anything above their first slab
-- (checked live 2026-12-18: 608 Delhivery 250gm and 15046 Xpressbees 250gm Surface refuse 0.35 kg; the 0.5 kg products take it and bill extra steps).
-- Every rate card that has them, current or not, so a card copied later carries the setting too. An admin can still change it per configuration.
UPDATE rate_card_rates r SET overweight_mode = 'split'
  FROM courier_services cs JOIN courier_providers cp ON cp.id = cs.provider_id
 WHERE cs.id = r.service_id AND cp.aggregator = 'shiprocket' AND cs.external_service_id IN ('608', '15046') AND r.overweight_mode <> 'split';

-- Their remembered refusals were for parcels sent whole; split parcels are accepted, so the quotes must not hide these couriers any more.
DELETE FROM courier_lane_refusals l USING courier_services cs, courier_providers cp
 WHERE cs.id = l.service_id AND cp.id = cs.provider_id AND cp.aggregator = 'shiprocket' AND cs.external_service_id IN ('608', '15046');
