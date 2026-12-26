import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { db, withSellerTransaction } from '../db/client.js';
import { audit } from '../lib/audit.js';
import { ShopifyError, encodeCredentials, exchangeCode, fetchOrder, gql, importOrder, loadChannel, normalizeShop, ownAppToken, readState, redirectUri, registerWebhooks, shopOf, shopifyReady, signState, syncChannel, validOauthHmac, validShopWebhook, type ShopifyCredentials } from '../lib/shopify.js';
import { requireSeller } from './seller.js';

const NONCE_COOKIE = 'nx_shopify_nonce';
const COOKIE_PATH = '/v1/channels/shopify';
const back = (reply: FastifyReply, result: string, reason?: string) => reply.redirect(`${config.FRONTEND_ORIGIN}/channels/shopify?shopify=${result}${reason ? `&reason=${encodeURIComponent(reason)}` : ''}`);

// These two routes are opened by the browser (a redirect to Shopify and back), so a missing session must lead the seller somewhere readable,
// not to a raw JSON 401 page.
async function sellerOrRedirect(request: FastifyRequest, reply: FastifyReply) {
  try { await requireSeller(request); }
  catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code === 401) return back(reply, 'error', 'Your NEXGO session has ended. Sign in, then connect your store again.');
    if (code === 403) return back(reply, 'error', (e as Error).message);
    throw e;
  }
}

/** Stores a store's credentials (NEXGO's app or the seller's own), registers the order webhooks and imports the first orders. */
async function saveConnection(sellerId: string, userId: string, shop: string, creds: ShopifyCredentials, requestId: string, via: 'nexgo_app' | 'own_app' = 'nexgo_app'): Promise<string> {
  const enc = encodeCredentials(creds);
  const channelId = await withSellerTransaction(sellerId, async (c) => {
    await c.query("DELETE FROM channel_connections WHERE seller_id=$1 AND provider='shopify' AND lower(store_url)=$2 AND encrypted_credentials IS NULL", [sellerId, `https://${shop}`]);
    const row = await c.query<{ id: string }>(`INSERT INTO channel_connections (seller_id,provider,display_name,store_url,state,encrypted_credentials,key_reference) VALUES ($1,'shopify',$2,$3,'connected',$4,$5)
      ON CONFLICT (seller_id,provider,display_name) DO UPDATE SET store_url=EXCLUDED.store_url,state='connected',encrypted_credentials=EXCLUDED.encrypted_credentials,key_reference=EXCLUDED.key_reference,last_error=NULL,updated_at=now() RETURNING id`,
    [sellerId, shop.replace('.myshopify.com', ''), `https://${shop}`, enc.ciphertext, enc.keyReference]);
    await audit(c, { sellerId, actorUserId: userId, action: 'channel.shopify_connected', targetType: 'channel', targetId: row.rows[0].id, requestId, metadata: { shop, via } });
    return row.rows[0].id;
  });
  // Neither of these may undo the connection: the token is saved, so failures are recorded on the store row where the seller can see them.
  const hooks = await registerWebhooks(shop, creds.accessToken).catch((e: Error) => ({ problems: [e.message] }));
  if ('problems' in hooks && hooks.problems?.length) await db.query('UPDATE channel_connections SET last_error=$2 WHERE id=$1', [channelId, `Live order updates are not active (${hooks.problems[0]}). Use Sync now to import orders.`.slice(0, 500)]);
  await syncChannel(channelId, 2).catch((e) => console.warn(`Initial Shopify sync failed: ${e.message}`)); // the error is already saved on the connection by syncChannel
  return channelId;
}

export async function shopifyRoutes(app: FastifyInstance) {
  // "Connect with your own app keys": the seller created an app in THEIR Shopify Dev Dashboard, installed it on their store and pastes its
  // Client ID + secret here. Works without NEXGO's app being public (Shopify's client credentials grant; app and store must share an
  // organisation). The keys are checked with Shopify before anything is saved, and kept only encrypted. Does not need SHOPIFY_CLIENT_* on the server.
  app.post('/v1/channels/shopify/connect-keys', { preHandler: requireSeller }, async (request, reply) => {
    const x = request.principal!;
    const input = z.object({
      shop: z.string().trim().min(1).max(200),
      clientId: z.string().trim().regex(/^[A-Za-z0-9_-]{16,100}$/, 'The Client ID is the 32-character code on the app\'s Settings page.'),
      clientSecret: z.string().trim().min(16).max(200),
    }).parse(request.body);
    const shop = normalizeShop(input.shop);
    if (!shop) return reply.code(422).send({ error: 'SHOP_ADDRESS', message: 'Enter the store address ending in .myshopify.com (Shopify admin > Settings > Domains), not your own domain.' });
    let creds: ShopifyCredentials;
    try { creds = await ownAppToken(shop, input.clientId, input.clientSecret); }
    catch (e) { return reply.code(422).send({ error: 'SHOPIFY_KEYS_REFUSED', message: (e as Error).message }); }
    // The token works only if the app may read orders: ask once so a missing scope is reported now, not at the first sync.
    try { await gql(shop, creds.accessToken, 'query{orders(first:1){nodes{id}}}'); }
    catch (e) {
      const m = (e as Error).message;
      return reply.code(422).send({ error: 'SHOPIFY_SCOPES', message: /access|scope|denied|approved/i.test(m) ? `The app is connected but cannot read orders (${m.slice(0, 160)}). Give the app the read_orders, read_customers and fulfillment scopes, release a new version, then try again.` : m });
    }
    try {
      const channelId = await saveConnection(x.sellerId, x.userId, shop, creds, request.id, 'own_app');
      const row = (await db.query<{ last_error: string | null; last_synced_at: string | null }>('SELECT last_error, last_synced_at FROM channel_connections WHERE id=$1', [channelId])).rows[0];
      return reply.code(201).send({ id: channelId, shop, lastError: row?.last_error ?? null, synced: !!row?.last_synced_at });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return reply.code(409).send({ error: 'STORE_TAKEN', message: 'This Shopify store is already connected to another NEXGO account.' });
      throw e;
    }
  });

  // App URL of the Shopify app (application_url in shopify.app.toml). Shopify opens it with ?shop=&hmac=&host=&timestamp= when a merchant
  // installs NEXGO from the App Store or opens it from their admin. A signed-in seller goes straight to the connection (OAuth); anyone else
  // signs in or signs up first and the connection continues by itself (AuthScreen reads shopify_install). Signed by Shopify, so nobody can
  // send a merchant here with a made-up shop.
  app.get('/v1/channels/shopify/launch', async (request, reply) => {
    const q = request.query as Record<string, string>;
    const shop = normalizeShop(q.shop ?? '');
    if (!shopifyReady()) return back(reply, 'error', 'Shopify is not configured on this server yet. Please contact support.');
    if (!shop || !validOauthHmac(q)) return back(reply, 'error', 'This link did not come from Shopify. Open NEXGO from your Shopify admin, or connect your store from Channels.');
    try { await requireSeller(request); }
    catch { return reply.redirect(`${config.FRONTEND_ORIGIN}/login?shopify_install=${encodeURIComponent(shop)}`); }
    const already = await db.query("SELECT 1 FROM channel_connections WHERE seller_id=$1 AND provider='shopify' AND lower(store_url)=$2 AND state='connected' AND encrypted_credentials IS NOT NULL", [request.principal!.sellerId, `https://${shop}`]);
    if (already.rowCount) return back(reply, 'connected');
    return reply.redirect(`/v1/channels/shopify/install?shop=${encodeURIComponent(shop)}`);
  });

  // Step 1: the seller types their shop domain; we send the browser to Shopify's consent screen.
  app.get('/v1/channels/shopify/install', { preHandler: sellerOrRedirect }, async (request, reply) => {
    if (!shopifyReady()) return back(reply, 'error', 'Shopify is not configured on this server yet. Please contact support.');
    const parsed = z.object({ shop: z.string().trim().min(1).max(200) }).safeParse(request.query);
    const shop = parsed.success ? normalizeShop(parsed.data.shop) : null;
    if (!shop) return back(reply, 'error', 'Enter your store address like my-store.myshopify.com (the address ending in .myshopify.com, not your custom domain).');
    const nonce = randomBytes(16).toString('hex');
    reply.setCookie(NONCE_COOKIE, nonce, { httpOnly: true, sameSite: 'lax', secure: config.COOKIE_SECURE, path: COOKIE_PATH, maxAge: 600 });
    const url = new URL(`https://${shop}/admin/oauth/authorize`);
    url.search = new URLSearchParams({ client_id: config.SHOPIFY_CLIENT_ID!, scope: config.SHOPIFY_SCOPES, redirect_uri: redirectUri(), state: signState(request.principal!.sellerId, shop, nonce) }).toString();
    return reply.redirect(url.toString());
  });

  // Step 2: Shopify sends the merchant back here with a one-time code, which we exchange for the store's access token.
  app.get('/v1/channels/shopify/callback', { preHandler: sellerOrRedirect }, async (request, reply) => {
    const x = request.principal!; const q = request.query as Record<string, string>;
    const nonce = request.cookies[NONCE_COOKIE]; reply.clearCookie(NONCE_COOKIE, { path: COOKIE_PATH });
    if (!shopifyReady()) return back(reply, 'error', 'Shopify is not configured on this server yet. Please contact support.');
    if (q.error) return back(reply, 'error', q.error_description || 'Shopify authorisation was declined.');
    const state = readState(q.state ?? ''); const shop = normalizeShop(q.shop ?? '');
    if (!validOauthHmac(q) || !state || !shop || state.h !== shop || state.s !== x.sellerId) return back(reply, 'error', 'The Shopify request could not be verified, or it expired. Start the connection again.');
    if (state.n !== nonce) { // signed for this seller and shop but the browser cookie is gone: a double click or a refresh of the callback
      const done = await db.query("SELECT 1 FROM channel_connections WHERE seller_id=$1 AND provider='shopify' AND lower(store_url)=$2 AND state='connected' AND encrypted_credentials IS NOT NULL", [x.sellerId, `https://${shop}`]);
      return done.rowCount ? back(reply, 'connected') : back(reply, 'error', 'The Shopify request could not be verified, or it expired. Start the connection again.');
    }
    try {
      await saveConnection(x.sellerId, x.userId, shop, await exchangeCode(shop, q.code), request.id);
      return back(reply, 'connected');
    } catch (e) {
      const clash = (e as { code?: string }).code === '23505';
      return back(reply, 'error', clash ? 'This Shopify store is already connected to another NEXGO account.' : (e as Error).message);
    }
  });

  // Order + lifecycle webhooks, signed by Shopify (HMAC of the raw body). Compliance topics are registered in the Dev Dashboard.
  // Shopify removes a webhook subscription after repeated failures, so errors that retrying cannot fix are answered 200 and kept on the store row.
  app.post('/v1/webhooks/shopify', { config: { rawBody: true, rateLimit: { max: 1200, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!request.rawBody) return reply.code(400).send({ error: 'RAW_WEBHOOK_BODY_REQUIRED' });
    const h = request.headers; const header = (n: string) => (typeof h[n] === 'string' ? (h[n] as string) : undefined);
    const topic = header('x-shopify-topic') ?? ''; const shop = normalizeShop(header('x-shopify-shop-domain') ?? '');
    // Signed by NEXGO's app, or by the seller's own app for a store connected with its keys.
    if (!(await validShopWebhook(request.rawBody.toString(), header('x-shopify-hmac-sha256'), shop))) return reply.code(401).send({ error: 'INVALID_WEBHOOK_SIGNATURE' });
    if (!shop) return reply.code(400).send({ error: 'UNKNOWN_SHOP' });
    const row = (await db.query<{ id: string; seller_id: string }>("SELECT id,seller_id FROM channel_connections WHERE provider='shopify' AND lower(store_url)=$1", [`https://${shop}`])).rows[0];
    if (!row) return { accepted: true, ignored: 'store not connected' }; // already disconnected on our side: acknowledge so Shopify stops retrying
    const body = (request.body && typeof request.body === 'object' ? request.body : {}) as { admin_graphql_api_id?: string; id?: number | string };
    const keep = (message: string, auth = false) => db.query("UPDATE channel_connections SET last_error=$2,state=CASE WHEN $3::boolean THEN 'error'::integration_state ELSE state END,updated_at=now() WHERE id=$1", [row.id, message.slice(0, 500), auth]);

    if (topic === 'app/uninstalled') {
      await db.query("UPDATE channel_connections SET state='disconnected',encrypted_credentials=NULL,key_reference=NULL,last_error='The store uninstalled the NEXGO app. Connect it again to resume syncing.',updated_at=now() WHERE id=$1", [row.id]);
    } else if (topic === 'shop/redact') {
      await db.query('DELETE FROM channel_connections WHERE id=$1', [row.id]);
    } else if (topic === 'orders/create' || topic === 'orders/cancelled' || topic === 'orders/updated') {
      const gid = body.admin_graphql_api_id ?? (body.id ? `gid://shopify/Order/${body.id}` : null);
      const ch = await loadChannel(row.id);
      if (ch && gid) {
        try { const node = await fetchOrder(shopOf(ch), ch.token, gid); if (node) await importOrder(ch, node); }
        catch (e) {
          if (e instanceof ShopifyError && (e.kind === 'auth' || e.kind === 'access')) { await keep(e.message, e.kind === 'auth'); return { accepted: true, error: e.kind }; }
          if (/warehouse/i.test((e as Error).message)) { await keep((e as Error).message); return { accepted: true, error: 'no warehouse' }; }
          throw e; // transient (network, database): a non-2xx makes Shopify retry later, and the import is idempotent
        }
      }
    } // customers/data_request and customers/redact: nothing is held outside the seller's own order records, so they are acknowledged.
    return { accepted: true };
  });
}
