import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
/* -------------------------------------------- */
/*  Where state lives                           */
/* -------------------------------------------- */

/**
 * The files that hold credentials or a record of who did what. They used to sit
 * next to this script — and the documented install copies the whole folder into
 * <FoundryData>/modules/gm-console/, which Foundry serves as static files to
 * anyone, with no login. One GET of /modules/gm-console/relay/secrets.json was
 * the master token, i.e. arbitrary JS in the GM's session.
 */
const STATE_FILES = ["secrets.json", "devices.json", "action-log.jsonl"];

/** @param {string} p */
function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/**
 * The Foundry Data directory `dir` sits in, if any: the nearest ancestor (or
 * `dir` itself) holding modules/, systems/ and worlds/ side by side.
 * @param {string} dir
 * @returns {string|null}
 */
function foundryDataRoot(dir) {
  let d = resolve(dir);
  for ( ;; ) {
    if ( ["modules", "systems", "worlds"].every(n => isDir(join(d, n))) ) return d;
    const up = dirname(d);
    if ( up === d ) return null;
    d = up;
  }
}

/** A per-user folder no web server serves: %APPDATA%\gm-console or ~/.config/gm-console. */
function userStateDir() {
  if ( process.platform === "win32" ) {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "gm-console");
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gm-console");
}

/**
 * Move state files left next to the script into `dir`, once. Each is copied to a
 * temp name, renamed into place, and only then removed from the old spot, so a
 * crash at any point leaves at least one whole copy. A file already present in
 * `dir` wins; the old copy is then only reported, never merged or deleted.
 * @param {string} dir
 * @returns {boolean} false if a copy failed (everything copied by this call is undone).
 */
function migrateState(dir) {
  const copied = [];
  for ( const name of STATE_FILES ) {
    const from = join(HERE, name);
    const to = join(dir, name);
    if ( !statSafe(from) ) continue;
    if ( statSafe(to) ) {
      console.warn(`[gm-console] ${from} is an old copy (the live one is ${to}); it is still web-served if this is a Foundry Data folder — delete it`);
      continue;
    }
    const tmp = `${to}.${process.pid}.tmp`;
    try {
      copyFileSync(from, tmp);
      renameSync(tmp, to);
      copied.push([from, to]);
    } catch ( err ) {
      console.warn(`[gm-console] could not move ${name} to ${dir}: ${err.message}`);
      try { unlinkSync(tmp); } catch {}
      for ( const [, f] of copied ) try { unlinkSync(f); } catch {}
      return false;
    }
  }
  for ( const [from, to] of copied ) {
    try {
      unlinkSync(from);
      console.log(`[gm-console] moved ${from} -> ${to}`);
    } catch ( err ) {
      console.warn(`[gm-console] copied ${from} to ${to} but could not delete the old one (${err.message}) — delete it by hand, it may be web-served`);
    }
  }
  // A bootstrap code from an earlier, unclaimed run is stale either way (a new
  // one is minted on every unclaimed start); do not leave it web-served.
  try { unlinkSync(join(HERE, "bootstrap-code.txt")); } catch {}
  return true;
}

/** @param {string} p */
function statSafe(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}

/**
 * GMC_STATE_DIR when set. Otherwise next to the script, as always — unless the
 * script runs from inside a Foundry Data folder, where that means web-served; then
 * a per-user folder, with the old files moved there once. Should that folder be
 * impossible to create, the relay keeps working from the old spot and says loudly
 * why it should not.
 * @returns {string}
 */
function chooseStateDir() {
  const explicit = process.env.GMC_STATE_DIR;
  if ( explicit ) {
    const dir = resolve(explicit);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch ( err ) {
      fatal(`GMC_STATE_DIR ${dir} cannot be created: ${err.message}`);
    }
    const data = foundryDataRoot(dir);
    if ( data ) console.warn(`[gm-console] WARNING: GMC_STATE_DIR ${dir} is inside the Foundry Data folder ${data}, which Foundry serves to anyone — the master token can be downloaded from there`);
    if ( dir !== resolve(HERE) ) migrateState(dir) || fatal(`could not move the relay's state into GMC_STATE_DIR ${dir}`);
    return dir;
  }
  const data = foundryDataRoot(HERE);
  if ( !data ) return HERE;
  const dir = userStateDir();
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if ( migrateState(dir) ) return dir;
  } catch ( err ) {
    console.warn(`[gm-console] could not create ${dir}: ${err.message}`);
  }
  console.warn(`[gm-console] WARNING: keeping secrets.json and devices.json in ${HERE}, inside the Foundry Data folder ${data}, which Foundry serves to anyone. Set GMC_STATE_DIR to a folder outside it.`);
  return HERE;
}

const STATE_DIR = chooseStateDir();
const DEVICES_FILE = join(STATE_DIR, "devices.json");
const LOG_FILE = join(STATE_DIR, "action-log.jsonl");
/**
 * Refuse to start rather than come up in a weaker state than the one on disk.
 * A secrets.json that exists but cannot be read or parsed used to leave TOKEN
 * empty, which silently reverts the relay to "unclaimed" and re-opens claiming
 * to whoever gets there first.
 * @param {string} why
 * @returns {never}
 */
function fatal(why) {
  console.error(`[gm-console] ${why}`);
  process.exit(1);
}

/**
 * Read a JSON state file. Missing is fine (fresh install); anything else is not.
 * @param {string} file
 * @returns {unknown|undefined} undefined when the file does not exist.
 */
function loadStateFile(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch ( err ) {
    if ( err.code === "ENOENT" ) return undefined;
    return fatal(`cannot read ${file}: ${err.message} — refusing to start with unknown state`);
  }
  try {
    return JSON.parse(raw);
  } catch ( err ) {
    return fatal(`${file} is not valid JSON (${err.message}) — refusing to start; fix or delete it`);
  }
}

export { DEVICES_FILE, HERE, LOG_FILE, STATE_DIR, fatal, loadStateFile };
