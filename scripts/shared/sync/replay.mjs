// S11 `replay` and `visible`: deterministic broadcasts and who may see them (sync-primitives.md §4 S11; patterns P7, P8).
//
//   S.replay.pack(input, {seed, startIn = 0})   the SENDER decides everything: input (targets, source, variant, ...) must be
//        plain JSON (it is copied; functions and undefined are refused, not silently dropped); pack adds `seed` (32-bit; a given
//        one or a fresh one), `at` (server ms to start: the replay clock + startIn) and `from` (the page). The packet is
//        frozen: a receiver adds nothing of its own (its selection, targets, Math.random, wall clock, toggles: bughunt R3-93,
//        R5-14, R1-07, R3-88). Throws while the server clock is unknown (D51: before the first time sync).
//   S.replay.rng(seed)        mulberry32 (pattern: invincible-splash): the same numbers on every client
//   S.replay.now()            server ms (epoch, D51) on this page's monotonic clock: performance.now() + an offset taken from
//                             io.serverNow() once (and on resync()). A wall-clock jump does not move it (R1-07, R2-15).
//                             NaN while the server clock is unknown (an unknown clock is never cached as the offset).
//   S.replay.at(serverMs)     -> the local monotonic ms (performance.now() scale) of that server moment (NaN: unknown)
//   S.replay.wait(serverMs)   -> ms from now until then (0 when past, and 0 when either time is unknown: play at once)
//   S.replay.resync()         take the offset again (after game.time.sync()); an unknown clock keeps the previous offset
//   S.replay.audience(rule)   ids of the ACTIVE users that may see it (visible.canSee)
//   S.replay.emit(bus, type, packet, rule)   send only to that audience (never a broadcast when gmOnly: protocol rule 1) and
//                             play it on this page too when this user may see it
//   canSee(user, {gmOnly, scene, token, vision})   the shared rule "may this viewer see it":
//        gmOnly -> GMs only; scene -> only users viewing that scene; token {hidden} -> hidden tokens only for GMs;
//        vision(user, token) -> the module's own fog/sight test for non-GMs (Foundry cannot answer it for another user).
// The three module clocks (maps shared-clock, IPU shared-clock, LETR clock) are NOT merged here (a behaviour change, [D?] 6).
// Protocol rules 2 and 3 (GM never executes player-editable data unchecked; no secrets in world documents or Data) are a
// review checklist, not code.

export function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function canSee(user, { gmOnly = false, scene = null, token = null, vision = null } = {}) {
  if ( !user ) return false;
  if ( gmOnly ) return !!user.isGM;
  if ( scene && user.viewedScene !== scene ) return false;
  if ( token ) {
    if ( token.hidden && !user.isGM ) return false;
    if ( vision && !user.isGM && !vision(user, token) ) return false;
  }
  return true;
}

function plainCopy(v, path = "input") {
  if ( v === null || typeof v === "string" || typeof v === "boolean" ) return v;
  if ( typeof v === "number" ) { if ( !Number.isFinite(v) ) throw new Error(`moinen-sync: replay ${path} is not finite`); return v; }
  if ( Array.isArray(v) ) return v.map((x, i) => plainCopy(x, `${path}[${i}]`));
  if ( typeof v === "object" ) {
    const proto = Object.getPrototypeOf(v);
    if ( proto !== Object.prototype && proto !== null ) throw new Error(`moinen-sync: replay ${path} is not plain data`);
    const out = {};
    for ( const [k, x] of Object.entries(v) ) out[k] = plainCopy(x, `${path}.${k}`);
    return out;
  }
  throw new Error(`moinen-sync: replay ${path} is ${typeof v}: the sender must resolve it to data`);
}
const deepFreeze = (o) => { if ( o && typeof o === "object" ) { Object.freeze(o); for ( const v of Object.values(o) ) deepFreeze(v); } return o; };

export function createReplay({ io, page }) {
  const mono = () => (typeof io.mono === "function" ? io.mono() : io.now());
  const server = () => (typeof io.serverNow === "function" ? io.serverNow() : io.now());
  let offset = null;
  const r = {
    rng: mulberry32,
    resync() { const o = Number(server()) - mono(); if ( Number.isFinite(o) ) offset = o; return offset ?? NaN; },
    now() { if ( offset === null ) r.resync(); return offset === null ? NaN : mono() + offset; },
    at(serverMs) { if ( offset === null ) r.resync(); return offset === null ? NaN : Number(serverMs) - offset; },
    wait(serverMs) { const d = Number(serverMs) - r.now(); return Number.isFinite(d) ? Math.max(0, d) : 0; },
    pack(input, { seed, startIn = 0 } = {}) {
      const body = plainCopy(input ?? {});
      if ( "seed" in body || "at" in body || "from" in body ) throw new Error("moinen-sync: replay input must not use seed/at/from");
      const now = r.now();
      if ( !Number.isFinite(now) ) throw new Error("moinen-sync: replay server clock unknown (the time is not synced yet)");
      const s = seed !== undefined ? Number(seed) >>> 0 : hash(`${page.id}:${io.randomID(16)}`);
      return deepFreeze({ ...body, seed: s, at: Math.round(now + (Number(startIn) || 0)), from: page.id });
    },
    audience(rule = {}) { return io.users().filter((u) => u.active && canSee(u, rule)).map((u) => u.id); },
    emit(bus, type, packet, rule = {}) {
      const to = r.audience(rule);
      const self = canSee(io.user(io.userId), rule);
      bus.emit(type, packet, { to, self });   // an empty audience sends nothing (bus), a GM-only packet never goes to all
      return to;
    }
  };
  return r;
}

function hash(s) { let h = 2166136261; for ( const c of String(s) ) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
