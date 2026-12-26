-- How a parcel heavier than the courier's base weight is handled is part of each courier's rate configuration (it differs per courier product):
--   'step'  = one shipment, charged base + additional steps (the default and the behaviour so far)
--   'split' = shipped as separate parcels of at most the base weight, each booked and charged on its own (e.g. "Delhivery 250gm": 350 g = 250 g + 100 g)
ALTER TABLE rate_card_rates ADD COLUMN IF NOT EXISTS overweight_mode text NOT NULL DEFAULT 'step';
ALTER TABLE rate_card_rates DROP CONSTRAINT IF EXISTS rate_card_rates_overweight_mode_check;
ALTER TABLE rate_card_rates ADD CONSTRAINT rate_card_rates_overweight_mode_check CHECK (overweight_mode IN ('step', 'split'));
