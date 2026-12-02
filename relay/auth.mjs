import { timingSafeEqual } from "node:crypto";
import { DEVICE_ROUTES, ROLE_CAPS, TOKEN, actorOf, clip, devices, logEvent, roleOf, send, sendJson } from "./server.mjs";

/* -------------------------------------------- */
/*  Auth                                        */
/* -------------------------------------------- */

/** Constant-time compare so a token cannot be guessed a character at a time. */
function sameSecret(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if ( bufA.length !== bufB.length ) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * @param {string|null} token
 * @returns {"master"|"device"|null}
 */
function authLevel(token) {
  if ( !token ) return null;
  // Guard the unclaimed state: without this, an empty TOKEN would make an empty
  // string compare equal to itself and hand out master.
  if ( TOKEN && sameSecret(token, TOKEN) ) return "master";
  return devices.has(token) ? "device" : null;
}

/**
 * The response header that says "this relay reads `Authorization: Bearer`". Sent
 * with the CORS headers, so only on answers to an authorised caller (and on the
 * bootstrap routes that get CORS); the module switches its fetches from the query
 * token to the header once it has seen it (scripts/relay-fetch.mjs, cleanup GMC-6).
 */
const AUTH_HEADER = "X-GMC-Auth";

/**
 * The token a request presents: `Authorization: Bearer <token>` when present,
 * otherwise `?token=` in the query string. Both stay accepted: EventSource cannot
 * set headers, and modules and tablet pages from before the header keep working.
 * A header that is present but not a bearer token is ignored (the query decides).
 * @param {URL} url
 * @param {import("node:http").IncomingMessage} [req]
 * @returns {string|null}
 */
function tokenOf(url, req) {
  const header = req?.headers?.authorization;
  const bearer = (typeof header === "string") ? /^\s*Bearer\s+(\S+)\s*$/i.exec(header)?.[1] : null;
  return bearer || url.searchParams.get("token");
}

/**
 * May a CORS preflight be approved without a token?
 *
 * Only for an /api/ route that needs a token, and only when the call announces it
 * will send `Authorization` (a preflight itself never carries that header, so the
 * token cannot be checked here). Approving it lets the browser send the call; the
 * call is then authorised like any other, and its answer gets CORS headers only if
 * the token is good, so nothing becomes readable cross-origin that was not before.
 * The open bootstrap routes keep their own rule (bootstrapAllowsCors).
 * @param {URL} url
 * @param {import("node:http").IncomingMessage} req
 * @returns {boolean}
 */
function preflightForBearer(url, req) {
  if ( !url.pathname.startsWith("/api/") || OPEN_ROUTES.has(url.pathname) ) return false;
  const asked = String(req?.headers?.["access-control-request-headers"] ?? "").toLowerCase();
  return asked.split(",").map(s => s.trim()).includes("authorization");
}

/**
 * The routes that answer without a token at all.
 *
 * An allowlist, for the same reason DEVICE_ROUTES is one: authorize() refuses
 * anything under /api/ that is not in it and holds no token, so a route added
 * later is unreachable-without-a-token by default and has to be named here on
 * purpose. Getting it wrong breaks the new route loudly; it never opens one.
 */
const OPEN_ROUTES = new Set(["/api/master/code", "/api/master/claim", "/api/pair/claim"]);

/**
 * The complete authorisation verdict for a request, computed from the tables as
 * they stand *right now*.
 *
 * Deliberately a pure function of live state rather than something a request
 * carries with it: authorisation is not a fact established once at the top of a
 * handler, it is a fact about a moment — and the moment that has to be
 * authorised is the one the side effect happens in, not the one the headers
 * arrived in. See readBody, which is where the second call lives.
 * @param {URL} url
 * @param {import("node:http").IncomingMessage} [req]  for the Authorization header (tokenOf)
 * @returns {{token: string|null, level: "master"|"device"|null, role: string|null,
 *            need: string|null, ok: boolean, status: number, body: unknown}}
 */
function authorize(url, req) {
  // An open route grants nothing and reads nothing from the token, so it reports
  // none — otherwise a token that merely rode along on the query string could
  // change its grant mid-body and fail a claim that never depended on it.
  if ( OPEN_ROUTES.has(url.pathname) ) {
    return { token: null, level: null, role: null, need: null, ok: true, status: 200, body: null };
  }
  const token = tokenOf(url, req);
  const level = authLevel(token);
  const verdict = { token, level, role: null, need: null, ok: true, status: 200, body: null };
  if ( !url.pathname.startsWith("/api/") ) return verdict;
  if ( !level ) return { ...verdict, ok: false, status: 401, body: "bad token" };
  verdict.role = (level === "master") ? "master" : roleOf(token);
  if ( level !== "device" ) return verdict;

  // What this device's role allows. A path missing from DEVICE_ROUTES is refused
  // outright, so adding an endpoint cannot silently hand it to a restricted
  // tablet.
  verdict.need = DEVICE_ROUTES.get(url.pathname) ?? null;
  if ( verdict.need && ROLE_CAPS[verdict.role]?.has(verdict.need) ) return verdict;
  return {
    ...verdict,
    ok: false,
    status: 403,
    body: {
      error: `this device is paired as "${verdict.role}" and may not use ${url.pathname}`,
      role: verdict.role,
      need: verdict.need
    }
  };
}

/**
 * Everything a verdict grants, as one comparable string.
 *
 * Compared across the body read so that a change of *identity* is caught, not
 * only a change of rights: re-authorising alone would accept a request whose
 * token stopped being one device and started being another.
 * @param {ReturnType<typeof authorize>} verdict
 */
function grantOf(verdict) {
  return `${verdict.level ?? "-"}/${verdict.role ?? "-"}/${devices.get(verdict.token)?.id ?? "-"}`;
}

/**
 * Answer a request its verdict refused, and record it where that is useful.
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {ReturnType<typeof authorize>} verdict
 */
function refuse(res, url, verdict) {
  // 401 is not logged: an unauthenticated caller can produce it at will, and the
  // ring bounds entries, so logging it would hand anyone an eraser for the audit
  // trail. A 403 had to present a real token to get that far.
  if ( verdict.status === 401 ) return send(res, 401, "bad token");
  // Probes run every 20 s on every tablet; logging their refusals would bury the
  // interesting entries under a metronome.
  if ( url.pathname !== "/api/probe" ) {
    // Clip: this is the one logged field a caller fully controls, and the ring
    // bounds entry *count*, not bytes. Unclipped, any device could post a few
    // hundred multi-kilobyte paths, evict every real entry and inflate the file —
    // destroying the audit trail on demand.
    logEvent({ event: "denied", ...actorOf(verdict.token), path: clip(url.pathname, 120), need: verdict.need });
  }
  return sendJson(res, verdict.status, verdict.body);
}

export { AUTH_HEADER, authLevel, authorize, grantOf, preflightForBearer, refuse, sameSecret, tokenOf };
