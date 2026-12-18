// Forwards the downloader's server routes from Cloudflare Pages to the Flask app on Render.
// The pages themselves are static files on Pages (scripts/build_static.py), so only /api/* and
// /healthz reach Render; when Render cannot start the server the user gets a clear message.

export const DEFAULT_ORIGIN = 'https://social-media-downloader-i07c.onrender.com';
export const UNAVAILABLE_MESSAGE =
  'Il downloader è momentaneamente non disponibile: il server si sta avviando o è in manutenzione. Riprova tra qualche minuto.';

const RENDER_DOWN_STATUSES = new Set([502, 503, 504]);
const BODYLESS_METHODS = new Set(['GET', 'HEAD']);

/** The Render origin from the RENDER_ORIGIN variable, if it is a valid https URL. */
export function resolveOrigin(env) {
  try {
    const url = new URL(env?.RENDER_ORIGIN || '');
    if (url.protocol === 'https:') return url.origin;
  } catch {
    // Not configured or malformed: use the default.
  }
  return DEFAULT_ORIGIN;
}

function unavailable() {
  return new Response(JSON.stringify({ error: UNAVAILABLE_MESSAGE }), {
    status: 503,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '60' },
  });
}

/**
 * @param {Request} request  the visitor's request to tools.antea.ai
 * @param {Record<string, string>} env  Pages environment variables
 * @param {typeof fetch} fetchImpl
 */
export async function proxyToOrigin(request, env, fetchImpl = fetch) {
  const incoming = new URL(request.url);
  const target = `${resolveOrigin(env)}${incoming.pathname}${incoming.search}`;
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.set('X-Forwarded-Host', incoming.host);
  headers.set('X-Forwarded-Proto', incoming.protocol.replace(':', ''));
  const hasBody = !BODYLESS_METHODS.has(request.method);
  let response;
  try {
    response = await fetchImpl(new Request(target, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
      ...(hasBody ? { duplex: 'half' } : {}),
    }));
  } catch {
    return unavailable();
  }
  // Render marks its own routing failures (sleeping or broken instance) with x-render-routing;
  // errors produced by the Flask app pass through untouched.
  if (RENDER_DOWN_STATUSES.has(response.status) && response.headers.has('x-render-routing')) return unavailable();
  return response;
}
