-- Every booking re-reads the seller's wallet balance (a SUM over all of the seller's wallet entries) while it holds the seller's wallet lock, so this read
-- decides how many bookings of one seller can be recorded per second. With the amounts in the index the sum is read from the index alone
-- (no visit to every table row). The table is small and append-only, so a plain (non-concurrent) build takes a moment.
CREATE INDEX IF NOT EXISTS wallet_entries_seller_balance ON wallet_entries (seller_id) INCLUDE (entry_type, amount_paise);
