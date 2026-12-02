/**
 * Operational log lines ("connected to …", "a newer tab took over …") behind the
 * client setting `gm-console.debug` (cleanup GMC-9). Off by default, so a normal
 * session's browser console carries only warnings and errors from this module.
 * Warnings and errors never go through here.
 *
 * Imports nothing (boards.mjs imports this and must stay free of cycles), hence the
 * module id spelled out here rather than taken from boards.mjs.
 */
const NS = "gm-console";

/** @returns {boolean} the debug setting, false when it cannot be read (before init, unregistered). */
export function debugOn() {
  try {
    return !!game.settings.get(NS, "debug");
  } catch {
    return false;
  }
}

/**
 * console.log with the module prefix, only while the debug setting is on.
 * @param {...unknown} args
 */
export function debugLog(...args) {
  if ( debugOn() ) console.log(`${NS} |`, ...args);
}
