import spec from '@/lib/server/apiSpec.json';

// The OpenAPI document behind Admin > API explorer. It is served here, after a session check, instead of being bundled into the page: a
// static JS chunk can be downloaded by anyone, and the backend keeps its own docs off in production so the route table is not public.
// Only a signed-in PLATFORM ADMIN gets it: the browser's session cookie is checked against the API's /v1/admin/me.

export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'no-store, private', 'x-robots-tag': 'noindex' };

// Where the API answers from this server, in the same order lib/api.js and next.config.mjs use: BACKEND_URL (the origin /v1 is proxied
// to); else NEXT_PUBLIC_API_BASE when it is an absolute URL (local dev default http://localhost:4010); else this Next server itself,
// whose /v1 rewrite reaches the API (the runtime image has no BACKEND_URL: the rewrite was fixed at build time).
function apiBase() {
  const proxied = process.env.BACKEND_URL?.replace(/\/$/, '');
  if (proxied) return proxied;
  const direct = process.env.NEXT_PUBLIC_API_BASE ?? 'http://localhost:4010';
  if (/^https?:\/\//.test(direct)) return direct.replace(/\/$/, '');
  return `http://127.0.0.1:${process.env.PORT || 3021}`;
}

export async function GET(request) {
  const cookie = request.headers.get('cookie') || '';
  if (!/(?:^|;\s*)nx_session=/.test(cookie)) return Response.json({ error: 'NOT_SIGNED_IN' }, { status: 401, headers: NO_STORE });
  let answer;
  try {
    answer = await fetch(`${apiBase()}/v1/admin/me`, { headers: { cookie, accept: 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(5000) });
  } catch (error) {
    console.error('api-docs: could not ask the API who is signed in', error?.cause?.code || error?.message || error);
    return Response.json({ error: 'API_UNREACHABLE' }, { status: 503, headers: NO_STORE });
  }
  if (answer.status === 401) return Response.json({ error: 'NOT_SIGNED_IN' }, { status: 401, headers: NO_STORE });
  if (!answer.ok) return Response.json({ error: 'ADMIN_ONLY' }, { status: 403, headers: NO_STORE });
  return Response.json(spec, { headers: NO_STORE });
}
