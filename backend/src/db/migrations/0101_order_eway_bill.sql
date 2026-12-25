-- E-way bill number on an order (12 digits). Couriers need it for parcels worth ₹50,000 or more (Shadowfax refuses them without it).
-- The seller adds it in Track > Edit order before booking; NULL = none.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS eway_bill_number text CHECK (eway_bill_number ~ '^\d{12}$');
