/**
 * One way to call the relay's HTTP API.
 *
 * Builds `${cfg.base}${path}?token=…` (the token only when `token` is true, the
 * default) plus any extra query values, and hands `init` to fetch unchanged:
 * no timeout of its own, callers pass a `signal` when they want one.
 * @param {{base: string, token?: string}} cfg   relay link (base URL + token)
 * @param {string} path                         e.g. "/api/ping"
 * @param {RequestInit} [init]
 * @param {{token?: boolean} & Record<string, string|number>} [query]
 * @returns {Promise<Response>}
 */
export function relayFetch(cfg, path, init = {}, { token = true, ...query } = {}) {
  const parts = [];
  if ( token ) parts.push(`token=${encodeURIComponent(cfg.token)}`);
  for ( const [k, v] of Object.entries(query) ) parts.push(`${k}=${encodeURIComponent(String(v))}`);
  return fetch(`${cfg.base}${path}${parts.length ? `?${parts.join("&")}` : ""}`, init);
}
