/**
 * The relay link as this browser has it configured: one reader for the three
 * client settings, shared by the transport and the pairing window (cleanup GMC-2).
 *
 * The two used to normalise the URL and token each in their own way. They still
 * want different things from the answer: the transport needs a link it can
 * connect with (on, URL and token all present), the pairing window needs the
 * relay address while there is no token yet, because it is where the token comes
 * from. Both are read off readLink() now, so a change to how a setting is cleaned
 * up happens in one place.
 *
 * No imports beyond MODULE_ID, so neither caller gets an import cycle out of it.
 */
import { MODULE_ID } from "./boards.mjs";

/** The client settings that make up the link, as "namespace.key" (the storage keys too). */
export const LINK_SETTINGS = Object.freeze(["relayUrl", "token", "enabled"].map(key => `${MODULE_ID}.${key}`));

/**
 * Turn what the GM typed into a base URL: trimmed, trailing slashes dropped.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeBase(value) {
  return String(value ?? "").trim().replace(/\/+$/, "");
}

/**
 * The link settings, cleaned up, plus why the link is not usable.
 *
 * `state` is "" when the link is up or deliberately off, "unconfigured" without a
 * relay URL, "unpaired" with a URL but no token. Off on purpose is not a problem to
 * report: the GM unticked it.
 * @returns {{enabled: boolean, base: string, token: string, state: ""|"unconfigured"|"unpaired"}}
 */
export function readLink() {
  const enabled = !!game.settings.get(MODULE_ID, "enabled");
  const base = normalizeBase(game.settings.get(MODULE_ID, "relayUrl"));
  const token = String(game.settings.get(MODULE_ID, "token") ?? "").trim();
  let state = "";
  if ( enabled && !base ) state = "unconfigured";
  else if ( enabled && !token ) state = "unpaired";
  return { enabled, base, token, state };
}

/**
 * The link the transport connects with, or null when it is not usable: switched
 * off, no URL, or no token yet.
 *
 * No token means "not paired yet", not "a credential worth trying". Connecting
 * with an empty one earns a 401 the moment the GM types the relay URL, which
 * latches the transport's authRejected and leaves a permanent red "your token was
 * rejected" toast on screen before any token has ever existed.
 * @returns {{base: string, token: string}|null}
 */
export function connectLink() {
  const { enabled, base, token } = readLink();
  if ( !enabled || !base || !token ) return null;
  return { base, token };
}

/**
 * The link the pairing window talks to: the relay address with whatever token
 * there is (possibly ""), or null without an address. Deliberately ignores
 * `enabled` and a missing token, the states connectLink() refuses, because the
 * pairing window is where a token comes from.
 * @returns {{base: string, token: string}|null}
 */
export function pairingLink() {
  const { base, token } = readLink();
  return base ? { base, token } : null;
}
