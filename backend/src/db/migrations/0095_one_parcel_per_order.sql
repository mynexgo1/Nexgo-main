-- Owner's rule (2026-12-19): an order is always ONE parcel, charged base + additional weight. Shipping in parts (0089, 0094) is gone from the code;
-- nothing reads overweight_mode any more. The values are reset so that API processes still on the previous version during a deploy stop splitting too.
UPDATE rate_card_rates SET overweight_mode = 'step' WHERE overweight_mode <> 'step';

-- Refusals remembered for 24 h were decided before a heavier product of the same company was tried.
DELETE FROM courier_lane_refusals l USING courier_services cs, courier_providers cp
 WHERE cs.id = l.service_id AND cp.id = cs.provider_id AND cp.aggregator = 'shiprocket';
