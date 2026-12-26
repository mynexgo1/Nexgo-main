-- Wallet debits for shipping now include 18% GST (amount_paise = freight + GST). gst_paise is the GST part of that amount, so the
-- ledger can show it in its own column. NULL on older rows (they were debited before GST was added and carry none).
ALTER TABLE wallet_entries ADD COLUMN gst_paise bigint CHECK (gst_paise IS NULL OR gst_paise >= 0);
