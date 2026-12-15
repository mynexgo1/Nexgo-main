-- A courier can refuse a parcel because of its WEIGHT (Shiprocket's Delhivery 250gm takes declared weights up to 0.25 kg only), not the lane.
-- refused_weight_g = the lightest parcel refused on this lane in the last 24 h; the refusal then applies only to parcels at least that heavy.
-- NULL (rows written before this) = any weight, as before.
ALTER TABLE courier_lane_refusals ADD COLUMN refused_weight_g integer;
