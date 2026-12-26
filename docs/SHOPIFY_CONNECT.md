# Connecting Shopify stores to NEXGO

Written 2026-12-07. This covers what works today, what each person has to do, and every open decision.

## Two ways a seller can connect

| | A. NEXGO's app ("Connect with Shopify") | B. Seller's own app ("Connect with your own app keys") |
|---|---|---|
| Who can use it | Only stores Shopify allows for the app's distribution (see below) | Any store whose owner creates the app in their own Shopify account |
| Seller effort | One click and approve | About 10 minutes in Shopify's Dev Dashboard (steps shown on the Marketplace page) |
| Shopify review | Needed for public distribution | Not needed |
| Token | Expiring offline token, refreshed automatically | 24-hour token, renewed automatically with the app's keys |
| Built | Yes (since 2026-10-22) | Yes (2026-12-07) |

Both put the store in the same list on Marketplace, import orders the same way (webhooks + a sync every 15 minutes), and push tracking back to Shopify after booking.

### Why sellers saw "The installation link for this app is invalid"
Shopify only lets an app install on stores its **distribution** allows. The Nexgo app is not public, so an ordinary store (e.g. Lucky_fashion, a store on a free trial) is refused before NEXGO is involved. Way B avoids this; making the app public fixes it for good.

## What the seller does for way B (shown on Marketplace > Shopify > "Show steps")
1. Sign in at **dev.shopify.com** with the Shopify account that **owns** the store (a staff or collaborator login does not work: Shopify requires the app and the store to be in the same organisation).
2. Apps > **Create app**, e.g. "NEXGO connector".
3. In the app version, paste the scopes from the page (Copy button) into **Access scopes**, leave "Embed app in Shopify admin" off, **Release**.
4. On the app's overview, **Install app** on the store.
5. App **Settings**: copy **Client ID** and **Client secret** into NEXGO with the `.myshopify.com` address, click **Connect store**.

NEXGO checks the keys with Shopify before saving anything and tells the seller what is wrong (wrong keys, app from another organisation, custom domain instead of `.myshopify.com`, app without order scopes). Keys are stored encrypted with the token. If the seller later deletes the app or rotates its secret, the store shows "Needs attention: connect the store again".

## To do now (in this order)
1. **Deploy** this code (no new migration). Then open Marketplace > Shopify on mynexgo.in and check the "Or connect with your own app keys" card is there.
2. **Connect Lucky_fashion with way B** together with the client, as the first real test. Then place a test order in that store and check it appears in Track > Ready to ship within 15 minutes (or press Sync now).
3. **Book that test order** and check the Shopify order gets marked fulfilled with the AWB.
4. **EC2 `.env`**: `FRONTEND_ORIGIN=https://mynexgo.in`, `SHOPIFY_PUBLIC_URL` empty or `https://mynexgo.in`. Restart backend + worker after any change.
5. **Rotate the Nexgo app's client secret** (it was pasted in chat): Dev Dashboard > Nexgo > Settings > rotate, put the new value in the EC2 `.env` and the local `.env`, restart.

## Decisions made (2026-12-07)
| # | Decision | Chosen |
|---|---|---|
| 1 | Long-term route | Public **unlisted** app; own-keys is the stop-gap until Shopify approves |
| 2 | Reuse or new app | Nexgo is on Custom distribution, so create a **new public app "NEXGO"** and swap keys in `.env` (old keys to `SHOPIFY_PREVIOUS_CLIENT_ID/SECRET`) |
| 3 | Scopes | Only the **13** in `shopify-app/shopify.app.toml` |
| 4 | Protected customer data | Request **name, address, phone and email** (email reason: shipment-tracking updates and recognising repeat customers) |
| 5 | Install flow | **Legacy flow ON** (`use_legacy_install_flow = true`, as in the toml) |
| 6 | Own-keys after approval | **Keep as it is** (both options visible, no code change) |
| 7 | Help for own-keys | **Support-assisted** for the first sellers; fix the on-page wording from what they see |

Remaining work is therefore: create the new public app, push the toml (`npx @shopify/cli@latest app config link`, then `app deploy`), request protected customer data, fill the listing, submit; then swap the keys in the EC2 `.env`.

## Original options considered

| # | Decision | Options | Recommendation |
|---|---|---|---|
| 1 | Long-term Shopify route | (a) public **unlisted** app, (b) public listed app on the App Store, (c) keep only way B | (a): one click for every seller, no App Store marketing needed |
| 2 | If (a) or (b): reuse the current app or create a new one | Shopify does not allow changing a custom-distribution app to public | Check Distribution in the Dev Dashboard. If it says Custom, create a new app "NEXGO" with public distribution and swap the keys in `.env` (the code accepts webhooks from both apps during the switch) |
| 3 | App permissions | Current version nexgo-3 asks for almost every scope (staff, payments, themes...) | Trim to the 13 scopes in `shopify-app/shopify.app.toml`; reviewers and merchants reject the long list |
| 4 | Protected customer data | Without it, imported orders have no name / address / phone | Request it in the Dev Dashboard (name, address, phone, email; reason: shipping labels and delivery) before the review |
| 5 | Legacy install flow | Off in nexgo-3 | Turn it on (NEXGO starts the install itself); either works today |
| 6 | Keep way B after the app is public | Keep as a fallback, or hide it | Keep, but move it under "Having trouble?" once the public app is live |
| 7 | Who helps sellers through way B | Seller alone, or NEXGO support on a call | Support on a call for the first sellers |

### Public app submission checklist (for decision 1 a/b)
- Distribution: Public (choose Unlisted if not wanted on the App Store).
- Scopes trimmed (decision 3); Protected customer data requested (decision 4).
- App URL `https://mynexgo.in/v1/channels/shopify/launch`; redirect URL `https://mynexgo.in/v1/channels/shopify/callback`.
- Compliance webhooks: `https://mynexgo.in/v1/webhooks/shopify/customers-data-request`, `.../customers-redact`, `.../shop-redact`.
- Listing basics: app name, icon (1200x1200), privacy policy `https://mynexgo.in/privacy-policy`, support e-mail, a test store login for the reviewer, a short screencast: sign up on NEXGO > Marketplace > Connect with Shopify > approve > an order appears in Track > book it > the order is fulfilled in Shopify.
- Review usually takes days to a few weeks; answer reviewer questions quickly.

## Other open items from the same day (not Shopify)
- **Xpressbees 250gm Surface**: Shiprocket has not enabled it for the API account. Ask Shiprocket to enable it and give its courier id, then enter it at Admin > Couriers > Courier ID > Set ID. Until then give the seller Delhivery 250gm (id 608) or Xpressbees Surface (id 51, priced from 0.5 kg).
- **Admin > All shipments** definitions to confirm with the client: "Pickup date" = the courier's first scan; "Attempts" = out-for-delivery scans (or NDR attempt + 1 when delivered after an NDR).
- Local `.env` / `.env.production` still carry old `FRONTEND_ORIGIN` values (vercel / mynexgo.com).

## For developers
- Code: `backend/src/lib/shopify.ts` (`ownAppToken`, `validShopWebhook`, refresh of own-app tokens in `refreshChannel`), `backend/src/routes/shopify.ts` (`POST /v1/channels/shopify/connect-keys`, shared `saveConnection`), `routes/shopifyCompliance.ts`, `components/LiveMarketplace.jsx`.
- Own-app credentials JSON: `{accessToken, expiresAt, clientId, clientSecret, grant: 'client_credentials'}` inside `channel_connections.encrypted_credentials`.
- Way B works even when `SHOPIFY_CLIENT_ID/SECRET` are not set on the server.
- Test: `cd backend && npm run test:e2e shopify` (27 checks: 13 for way A, 14 for way B).
