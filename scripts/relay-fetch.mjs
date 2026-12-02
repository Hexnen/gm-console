/**
 * One way to call the relay's HTTP API.
 *
 * The token travels in an `Authorization: Bearer …` header once the relay has said
 * it reads one, and in the query string (`?token=…`) until then (cleanup GMC-6).
 * A query token ends up in access logs and proxy logs; a header does not. The
 * EventSource (transport.mjs connect) keeps the query form: SSE cannot set headers.
 *
 * Backward compatible both ways, because the relay is redeployed separately:
 *  - a relay that reads the header says so on every authenticated answer
 *    (`X-GMC-Auth: bearer`, exposed to CORS). Until this page has seen that from a
 *    relay base, it sends the query form, which every relay version accepts. So the
 *    first call per page load and relay is a query call, later ones use the header.
 *  - a relay that stopped reading the header (rolled back) answers a header call
 *    with a 401, or with no CORS on the preflight, which fetch reports as a
 *    TypeError. Either way this forgets the capability and repeats the call once in
 *    the query form, so a rollback never reads as "token rejected".
 * Calls that carry no token (`{token: false}`) are unchanged.
 *
 * No timeout of its own: callers pass a `signal` when they want one.
 * @param {{base: string, token?: string}} cfg   relay link (base URL + token)
 * @param {string} path                         e.g. "/api/ping"
 * @param {RequestInit} [init]
 * @param {{token?: boolean} & Record<string, string|number>} [query]
 * @returns {Promise<Response>}
 */
export async function relayFetch(cfg, path, init = {}, { token = true, ...query } = {}) {
  const base = cfg.base;
  if ( !token ) return fetch(relayUrl(base, path, query), init);
  if ( headerBases.has(base) ) {
    let res = null;
    try {
      res = await fetch(relayUrl(base, path, query), withBearer(init, cfg.token));
    } catch ( err ) {
      // An abort is the caller's own timeout, not a sign of an old relay.
      if ( (err?.name === "AbortError") || (err?.name === "TimeoutError") || init.signal?.aborted ) throw err;
    }
    if ( res && (res.status !== 401) ) return res;
    // A 401 or a refused preflight: perhaps a relay that no longer reads the
    // header. Forget it and ask once more the way every relay understands.
    headerBases.delete(base);
  }
  const res = await fetch(relayUrl(base, path, { token: cfg.token, ...query }), init);
  learn(base, res);
  return res;
}

/**
 * Relay bases (as configured, normalised) that answered with `X-GMC-Auth: bearer`
 * on this page. Per page load: a fresh page starts with the query form again.
 * @type {Set<string>}
 */
const headerBases = new Set();

/** The header a relay sends when it reads `Authorization: Bearer`. */
export const AUTH_HEADER = "X-GMC-Auth";

/**
 * Remember a relay that reads the header. Only an authenticated answer carries it
 * (the relay sends it with its CORS headers), so a 401 never teaches anything.
 * @param {string} base
 * @param {Response} res
 */
function learn(base, res) {
  try {
    if ( String(res?.headers?.get?.(AUTH_HEADER) ?? "").toLowerCase().split(/[\s,]+/).includes("bearer") ) headerBases.add(base);
  } catch {
    /* a response without readable headers teaches nothing */
  }
}

/**
 * @param {string} base
 * @param {string} path
 * @param {Record<string, unknown>} query
 * @returns {string}
 */
function relayUrl(base, path, query) {
  const parts = [];
  for ( const [k, v] of Object.entries(query) ) parts.push(`${k}=${encodeURIComponent(String(v))}`);
  return `${base}${path}${parts.length ? `?${parts.join("&")}` : ""}`;
}

/**
 * `init` with the bearer header added, whatever shape its headers have.
 * @param {RequestInit} init
 * @param {string} token
 * @returns {RequestInit}
 */
function withBearer(init, token) {
  const headers = new Headers(init.headers ?? {});
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers };
}

/** Tests only: forget every learned relay. */
export function _resetRelayAuth() {
  headerBases.clear();
}
