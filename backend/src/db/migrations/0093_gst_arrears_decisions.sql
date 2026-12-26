-- GST on parcels booked before wallet debits carried it (wallet_entries.gst_paise IS NULL on the booking debit, see 0091).
-- This migration charges NOBODY. It is the permanent record of what was decided per seller and period: collected, already collected by
-- hand, or waived; by whom, approved by whom, and why. An admin records each decision (Admin > seller > GST on old parcels); only a decision
-- with charged_paise > 0 debits the wallet, once, in the same transaction (wallet_entries.reference_type 'gst_arrears', reference_id = id).
-- Rows are never changed or deleted: a mistake is corrected with a wallet credit / debit note that names the decision.
CREATE TABLE gst_arrears_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL REFERENCES sellers(id),
  period_start date NOT NULL, -- India booking dates, both included
  period_end date NOT NULL,
  parcel_count integer NOT NULL CHECK (parcel_count > 0),
  gst_due_paise bigint NOT NULL CHECK (gst_due_paise > 0),
  already_collected_paise bigint NOT NULL CHECK (already_collected_paise >= 0), -- deducted by hand earlier (debit notes)
  charged_paise bigint NOT NULL CHECK (charged_paise >= 0),                     -- debited by this decision
  waived_paise bigint GENERATED ALWAYS AS (gst_due_paise - already_collected_paise - charged_paise) STORED,
  reason text NOT NULL CHECK (length(btrim(reason)) >= 10),
  approved_by text NOT NULL CHECK (length(btrim(approved_by)) >= 2), -- the person who took the business decision
  decided_by uuid NOT NULL REFERENCES users(id),                      -- the admin who recorded it
  decided_at timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start),
  CHECK (already_collected_paise + charged_paise <= gst_due_paise)
);
CREATE INDEX gst_arrears_decisions_seller ON gst_arrears_decisions (seller_id, period_start);
ALTER TABLE gst_arrears_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY gst_arrears_decisions_tenant_scope ON gst_arrears_decisions USING (seller_id = NULLIF(current_setting('app.seller_id', true), '')::uuid);

CREATE FUNCTION gst_arrears_decisions_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'gst_arrears_decisions is append-only: correct a mistake with a wallet note that names the decision' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER gst_arrears_decisions_no_change BEFORE UPDATE OR DELETE ON gst_arrears_decisions
  FOR EACH ROW EXECUTE FUNCTION gst_arrears_decisions_append_only();
