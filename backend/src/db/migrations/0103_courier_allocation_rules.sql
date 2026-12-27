-- Courier rules (Settings > Courier rules): which couriers to try, and in which order, for the orders a rule fits. Used by automatic assignment only.
-- Active rules are checked High to Low, the older rule first when the priority is the same; the first one that fits the order is used.
CREATE TABLE IF NOT EXISTS courier_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  weight_op text NOT NULL CHECK (weight_op IN ('up_to', 'above', 'equal')),
  weight_g integer NOT NULL CHECK (weight_g > 0),                    -- compared with the billed weight (the greater of dead and volumetric)
  zone text NOT NULL,                                                -- an area, or a state / union territory by its standard name (see the check below)
  payment text NOT NULL CHECK (payment IN ('any', 'cod', 'prepaid')),
  value_op text NOT NULL CHECK (value_op IN ('above', 'below', 'equal')),
  value_paise bigint NOT NULL CHECK (value_paise >= 0),              -- 'above' 0 = any order value
  couriers text[] NOT NULL CHECK (cardinality(couriers) BETWEEN 1 AND 6), -- courier company names, in the seller's order
  strategy text NOT NULL CHECK (strategy IN ('cost', 'speed', 'performance', 'manual')),
  priority text NOT NULL CHECK (priority IN ('high', 'medium', 'low')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);
-- Set here, not in the table above, so a database that already has the first version of this table gets the states too. The API checks the exact name (lib/indiaStates.ts).
ALTER TABLE courier_rules DROP CONSTRAINT IF EXISTS courier_rules_zone_check;
ALTER TABLE courier_rules ADD CONSTRAINT courier_rules_zone_check CHECK (zone IN ('pan_india', 'delhi_ncr', 'mumbai', 'bangalore', 'metro', 'tier2') OR zone ~ '^[A-Z][A-Za-z ]{2,59}$');
CREATE INDEX IF NOT EXISTS courier_rules_seller ON courier_rules (seller_id, created_at);

ALTER TABLE courier_rules ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS courier_rules_tenant_scope ON courier_rules;
CREATE POLICY courier_rules_tenant_scope ON courier_rules USING (seller_id = NULLIF(current_setting('app.seller_id', true), '')::uuid);
