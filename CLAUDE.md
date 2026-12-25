@AGENTS.md

# NEXGO

The full dated decision log is `docs/HISTORY.md` (about 160 KB). Grep it for a topic; never read the whole file. Add new decisions there as a dated paragraph and keep this file short.

**Last task:** Shadowfax direct integration (`docs/plans/shadowfax.md`), built 2026-12-25, not yet run against the live accounts.

## What it is
A multi-courier shipping aggregator for Indian sellers, with a seller console and a platform admin panel. Sellers sync their stores (Shopify), create orders (single or bulk), compare courier rates, book, track, handle NDR / RTO / weight disputes, and settle money through the wallet, COD remittance and GST invoices. Couriers are booked through aggregator plugins: Lorrigo, Shiprocket and Shadowfax (direct, two accounts).

## Stack
- Frontend: Next.js 16 (App Router), React 19, plain JS, port 3021. Read `node_modules/next/dist/docs/` before using Next APIs.
- Backend: `backend/`, Fastify 5 + TypeScript.
  - Routes: `src/routes/*`.
  - Migrations: `src/db/migrations/NNNN_*.sql` (latest 0100). Never edit a migration that is already applied.
  - Job runner: `src/worker.ts`.
- Database: Postgres, on AWS RDS in production. It is private and reachable only from the EC2 host.
- Deploy: on the EC2 run `bash deploy/ec2/deploy.sh` (docker compose: migrate, backend + worker, web, behind host nginx). Domain https://mynexgo.in.
- One env file: root `.env` (git-ignored; template `.env.example`). It holds production secrets. **Never run a script that loads it without setting `DATABASE_URL` yourself.**
- `lib/api.js` is the only fetch client. Screen id ↔ URL map: `lib/routes.js`. Seller screens are `components/Live*.jsx`. Shared UI: `components/Kit.jsx`.

## Couriers (aggregator plugins)
- Contract: `backend/src/couriers/aggregators/types.ts`. List: `aggregators/index.ts`. Adapters: `couriers/lorrigo.ts`, `couriers/shiprocket.ts`, `couriers/shadowfax.ts`.
- Registry: `couriers/registry.ts`. Nothing else names an aggregator.
- Credentials come from env or Admin > Integrations (AES-GCM in `aggregator_credentials`). Webhooks go to `/v1/webhooks/aggregators/:id` and then `ingestUpdate` (`lib/trackingIngest.ts`). The tracking poll is `lib/trackingPoll.ts`.
- Bookings:
  - `booking_attempts` + reconciler; adapters implement `findBooking`.
  - Per-aggregator rate limiter: `couriers/aggregatorLimiterShared.ts`.
  - Assign and cancel run from DB queues (`lib/assignQueue.ts`, `lib/cancelQueue.ts`).
- A courier service is offered only if it is active, has an `external_service_id` (when it goes through an aggregator), and the admin has given the seller access + a rate card (Admin > Assign courier & rates).
- New aggregator: `cd backend && npm run new:aggregator -- <id> "<Label>"`, then `docs/ADD_AN_AGGREGATOR.md`.

## Money and order rules (owner decisions, do not change)
- One order = one parcel, always. Never split.
- Billed weight = max(dead weight, volumetric). Volumetric = L×W×H mm³ / 5000 (`volumetricWeightG` in `lib/money.ts`). Orders store `volumetric_weight_g`: change it together with the box.
- Price = slab base + ceil(extra / additional step) × additional price (`calculateRate`), plus the COD fee. GST 18% is added on top of every shipping, RTO and weight-dispute debit (GST part in `wallet_entries.gst_paise`).
- The chooser quotes by `orderId`, so the price shown = the wallet debit (`lib/orderLane.ts`, shared with booking).
- RTO: debit the return leg + GST; credit back the booking's COD fee + its GST once.
- Wallet ledger is append-only. Refunds use idempotency keys (exactly once).
- Box note: `lib/boxWeight.js` / `components/BoxWeightNote.jsx` warn when the box bills more than 3× the real weight.

## UI rules
- No gradients. Use `askConfirm` / `askText` (`lib/dialog.js`), never native dialogs.
- Every download offers Excel and CSV (`lib/exportFile.js`).
- Workspace tables use FitTable (`.nx-fit` in `app/globals.css`).
- Track: reasons show as a short label + eye icon (`Peek` / `Reason` in `LiveTrack.jsx`); row actions live only in the ⋮ menu.

## Checks before committing
- Root: `npm run lint && npm test`. Also `npm run build` for bigger changes.
- `cd backend && npm run check`.
- After any route change: `npm run api-spec` (`tests/apiSpec.test.mjs` fails when the spec is stale).
- e2e: only `cd backend && npm run test:e2e <suite...>` (a fresh DB per suite, provider env explicit). It needs local Postgres: `pg_ctl -D "$TEMP/pgnew6" -o "-p 5544" -l "$TEMP/pg6.log" start` (user nx). Stop it afterwards.
- Push: `gh auth switch -u riju-talk && gh auth setup-git && git push origin main`, then `gh auth switch -u rj-tower`. Commit or push only when asked.
- Screenshots and files for the user go to Downloads.

## When compacting
Keep: the current task and its plan file, files changed and why, failing test output, decisions the user made this session, and open questions for the client. Drop: file dumps, passing test output and screenshot script details.
