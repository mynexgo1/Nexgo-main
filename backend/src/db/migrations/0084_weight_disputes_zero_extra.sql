-- A courier weight discrepancy must reach the seller even when the seller's own rate card prices the courier's weight the same as the declared
-- one (e.g. no additional-weight price, or a base slab that already covers it). Until now the table refused such a row
-- (CHECK disputed_charge_paise > original_charge_paise), so the import skipped it and the seller's Weight page stayed empty while the courier
-- still held the excess from the platform. The extra charge to the seller may now be zero; it can never be negative.
DO $$
DECLARE c text;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'weight_disputes'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) ~ 'disputed_charge_paise > original_charge_paise'
  LOOP
    EXECUTE format('ALTER TABLE weight_disputes DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE weight_disputes DROP CONSTRAINT IF EXISTS weight_disputes_charge_not_lower;
ALTER TABLE weight_disputes ADD CONSTRAINT weight_disputes_charge_not_lower CHECK (disputed_charge_paise >= original_charge_paise);
