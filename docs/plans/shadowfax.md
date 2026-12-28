# Shadowfax direct integration (two accounts), like Lorrigo and Shiprocket

## Shape
- Two aggregator plugins that share one adapter, because each account has its own token and its own prices:
  - `shadowfax-surface` = "NEXGO Surface" (zone-wise rates)
  - `shadowfax-brand` = "NEXGO Brand" (flat rate)
- Code: `couriers/shadowfax.ts` (adapter) plus `couriers/aggregators/shadowfax-surface/index.ts` and `shadowfax-brand/index.ts` (thin plugins). Add both to `aggregators/index.ts`.
- Credentials: env `SHADOWFAX_SURFACE_TOKEN`, `SHADOWFAX_BRAND_TOKEN` and optional `SHADOWFAX_BASE_URL` (default https://dale.shadowfax.in/api), or saved on Admin > Integrations. The tokens go only into `.env` on the EC2, never into git.

## Adapter (from the docs read)
- Auth: `Authorization: Token <token>`. The token does not expire.
- Serviceability: `GET /v1/clients/serviceability/?service=customer_delivery&pincodes=` before creating the order. A "no" becomes a lane refusal.
- Book: `POST /v3/clients/orders/`.
  - Sends `order_details` (client_order_id = our hashed ref, payment_mode, cod_amount, product_value, actual_weight in kg), `customer_details`, `pickup_details` / `return_details` from the warehouse, and `product_details` from the items.
  - The AWB comes back in `data.awb_number`.
  - The answer is always HTTP 200. `message: "Failure"` is a refusal.
  - A duplicate client_order_id returns the existing `AWB`, so we reuse it. That gives retries and `findBooking` for free.
- Cancel: `POST /v3/clients/orders/cancel/ {request_id: awb}`.
- Track poll: `GET /v4/clients/orders/{awb}/track/`, rotating AWBs like Shiprocket.
- Webhook: `POST /v1/webhooks/aggregators/shadowfax-surface|brand`.
  - Checked against a static `Authorization` header token, which we set in Shadowfax 360.
  - Payload: awb_number, event, status, comments, event_timestamp. It goes into `ingestUpdate`.
- Status map: picked / recd_at_fwd_hub mean in transit; ofd / assigned_for_delivery mean out for delivery; delivered; nc / na / cid / on_hold / reopen_ndr mean NDR (reason from comments); rto* means RTO; rts_d means returned; cancelled* is logged only.
- NDR actions: `POST /v3/clients/order_update/` with status_update (reattempt / RTO). If the exact fields stay unclear, mark `ndrAction: false`.
- No wallet-balance API, so the `balance` capability is off. The rate calculator (`/v1/clients/rate_calculator/`) is not used for prices: NEXGO rate cards set the price, as for the other two.

## Migration 0100 `shadowfax_direct_couriers.sql`
- Registers the two aggregators in `courier_aggregators`.
- Adds two providers, each with one service:
  - "Shadowfax Surface (direct)" on `shadowfax-surface`, mode surface;
  - "Shadowfax Brand (direct)" on `shadowfax-brand`.
- `external_service_id` = 'Regular' (order_service, both accounts since 2026-12-28), so both count as bookable.
- The Shadowfax services that come through Lorrigo and Shiprocket stay as they are, separate rows.
- Sellers still see nothing until an admin assigns them and publishes a rate card.

## Tests
- Fake Shadowfax (`tests/support/fakeShadowfax.mjs`) covering book, duplicate, failure-at-200, cancel, track and webhook.
- e2e suite `shadowfax.mjs`; the plugin contract test picks it up automatically.
- `npm run api-spec`, lint, root tests and `npm run check`.

## Still to read or ask
- Docs pages not read yet: order lifecycle (full status list), serviceability response, rate limits, errors, NDR fields. I'll fetch them while building.
- The order API shows no box dimension fields. Ask Shadowfax whether volumetric weight is billed on their side.
- Ask Shadowfax for the webhook header token setup in 360 and for a staging token, so the first test does not book a real pickup.
- One live test booking per account after deploy.
