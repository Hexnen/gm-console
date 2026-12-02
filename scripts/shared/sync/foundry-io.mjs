// The io adapter over Foundry v14 globals. The only file of the library (with index.mjs) that touches Foundry; test/sim.mjs
// builds the same shape for node. Call after Foundry's "init" started: game.socket and game.userId exist then (the socket
// connects before init, TH's old registerTabLeader relied on it), but game.users does NOT: client/game.mjs Game#initialize
// calls Hooks.callAll("init") and only later setupGame() -> initializeDocuments() creates the world collections [K v14 build
// 363, game.mjs:652 vs :730]. users()/user() therefore read game.users lazily (empty until "setup"; the sync pilot in TH
// found this live: sync() in init threw).
//
// io shape (every primitive takes it):
//   userId, now(), setTimer(fn, ms), clearTimer(t), randomID(n)
//   users() -> [User]          user-likes with id, role, isGM, active, viewedScene, hasPermission(p)
//   user(id) -> User | null
//   socket {emit(channel, msg, {recipients}?), on(channel, fn(msg, senderId))} | null
//   onConnect(fn)              socket.io "connect" (a REconnect: the first connect happened before init)
//   query(userId, name, data, {timeout}) -> Promise          User#query (F2)
//   registerQuery(name, fn)    CONFIG.queries[name] = fn
//   hooks {on(name, fn)}
//   session {get(k), set(k, v)} | null                       sessionStorage (per tab; copied by "duplicate tab", F13 [W])
//   broadcastChannel(name) -> {post(msg), on(fn), close()} | null   same browser only (F13 [W])
//   onPageHide(fn), onPageShow(fn(persisted)), ready(fn)
//   trace                      the page's event ring
// stage 1b (S5-S11):
//   online()                   the socket is connected (socket.io `connected`; a silent network cut shows late [W])
//   serverNow()                server EPOCH ms, NaN while unknown (D51, serverEpoch below; never this computer's Date.now)
//   mono()                     performance.now(): local, never jumps
//   sceneId()                  the scene this page's canvas shows (canvas.scene, else game.scenes.viewed)
//   deletion()                 new ForcedDeletion() (F8 [K] common/data/operators.mjs)
//   doc(ref) -> {id, read(), update(changes, options)} | null    ref: a Document or a UUID (resolved at each call)
//   settings {scope(key), get(key), exists(key), set(key, value, options), onChange(fn(key, {source, options, userId}))}
//       key = "namespace.name". F9 [K] client-settings.mjs:291-300 (world: update the first Setting, else create; options
//       reach every client), setting.mjs:41-51 (create/updateSetting everywhere with userId); F10 [K] :312-329 (client:
//       localStorage, clientSettingChanged only in the writing tab) + the `storage` event in the other tabs [W].
//       refresh(key) -> Promise<boolean>   (0.2.5, D90) re-read a world setting from the server and replay what this page's
//       copy lacks as the broadcast it missed (see settingsIO); true when the copy now matches the server.
import { settingDiff } from "./world-store.mjs";

export function foundryIO({ trace = null } = {}) {
  const g = globalThis;
  const game = g.game;
  if ( !game?.socket ) throw new Error("moinen-sync: Foundry is not initialised yet (call in init or later)");
  const store = (name) => {
    try {
      const s = g[name];
      if ( !s ) return null;
      return { get: (k) => s.getItem(k), set: (k, v) => s.setItem(k, v) };
    } catch { return null; }
  };
  return {
    userId: game.userId,
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t),
    randomID: (n = 16) => g.foundry.utils.randomID(n),
    serverNow: () => serverEpoch(game),
    mono: () => (typeof g.performance?.now === "function" ? g.performance.now() : Date.now()),
    online: () => !!game.socket?.connected,
    sceneId: () => g.canvas?.scene?.id ?? game.scenes?.viewed?.id ?? null,
    deletion: () => new g.foundry.data.operators.ForcedDeletion(),
    doc: (ref) => {
      const get = () => (typeof ref === "string" ? g.fromUuidSync?.(ref) ?? null : ref ?? null);
      const d = get();
      if ( !d ) return null;
      return {
        id: d.uuid ?? d.id,
        read: () => get()?._source ?? null,
        update: (changes, options) => { const x = get(); return x ? x.update(changes, options) : Promise.reject(new Error("noDoc")); }
      };
    },
    settings: settingsIO(g, game),
    users: () => game.users?.contents ?? [],
    user: (id) => game.users?.get(id) ?? null,
    socket: {
      emit: (channel, msg, opts) => (opts ? game.socket.emit(channel, msg, opts) : game.socket.emit(channel, msg)),
      on: (channel, fn) => game.socket.on(channel, fn)
    },
    onConnect: (fn) => game.socket.on("connect", fn),
    query: async (userId, name, data, opts) => {
      const u = game.users?.get(userId);
      if ( !u ) throw new Error(`User [${userId}] is not active`);
      return u.query(name, data, opts);
    },
    registerQuery: (name, fn) => { g.CONFIG.queries[name] = fn; },
    hooks: { on: (name, fn) => g.Hooks.on(name, fn), off: (name, id) => g.Hooks.off(name, id) },
    session: store("sessionStorage"),
    broadcastChannel: (name) => {
      if ( typeof g.BroadcastChannel !== "function" ) return null;
      const ch = new g.BroadcastChannel(name);
      return { post: (m) => ch.postMessage(m), on: (fn) => ch.addEventListener("message", (e) => fn(e.data)), close: () => ch.close() };
    },
    onPageHide: (fn) => g.addEventListener?.("pagehide", (e) => fn(!!e.persisted)),
    onPageShow: (fn) => g.addEventListener?.("pageshow", (e) => fn(!!e.persisted)),
    ready: (fn) => { if ( game.ready ) fn(); else g.Hooks.once("ready", fn); },
    trace
  };
}

// D51 (0.2.2): the server's clock as EPOCH ms, the same number on every client, continuing across server/world restarts.
// game.time.serverTime alone is NOT epoch: the server answers the "time" socket with game.activity.serverTime =
// Date.now() - start, where start is taken when the WORLD launches (dist/components/activity.mjs: #i sets #s = Date.now(),
// get serverTime(){return Date.now()-this.#s}; dist/packages/world.mjs launch: t.activity = new Activity(this)), and the client
// only adds its own elapsed Date.now() since the last sync (client/helpers/time.mjs:80-83, sync :174-200 every 30 s). So it is
// world uptime: it restarts from 0 at every launch, and the server sends no epoch with it. The epoch of that launch IS shared:
// right after `new Activity` the launch sets world.lastPlayed = (new Date).toString() and vends the world source to every
// client (world.mjs launch `const l={lastPlayed:...}; this.updateSource(l)`, #g `world:c.vend()`; client game.mjs:619
// game.world). Date.parse(Date#toString) round-trips to the second (ECMAScript Date.parse). epoch = launch + uptime is then
// - the same on every client (one string, uptime synced Cristian-style), whatever their wall clocks say (R4-32);
// - comparable across a restart: a lease `until` written in the previous boot keeps its real meaning (the old uptime-based
//   value would look valid for the whole previous uptime), and a 0.2.1 record (an uptime, ~1e6..1e9) reads as long expired;
// - early by at most ~1 s (toString drops the ms and is taken a few ms after the uptime start), identically on every client.
// NaN when it cannot be known, never a guess: before game.time exists (init: game.mjs:722 creates it in setupGame) or before
// its first sync answered (#time = {} -> undefined + dt), a sync answered {} (the world was going down), lastPlayed missing or
// unparsable. Callers treat NaN as "time unknown" (lease: do not claim; replay: no packet).
const MIN_EPOCH = 946684800000;   // 2000-01-01: anything below is not an epoch
let lastBoot = { s: undefined, v: NaN };
export function bootEpoch(lastPlayed) {
  if ( lastPlayed === lastBoot.s ) return lastBoot.v;
  const v = typeof lastPlayed === "string" ? Date.parse(lastPlayed) : NaN;
  lastBoot = { s: lastPlayed, v: Number.isFinite(v) && v > MIN_EPOCH ? v : NaN };
  return lastBoot.v;
}
let warned = false;
export function serverEpoch(game) {
  let up;
  try { up = game?.time?.serverTime; } catch { return NaN; }
  if ( typeof up !== "number" || !Number.isFinite(up) ) return NaN;
  const base = bootEpoch(game?.world?.lastPlayed);
  if ( Number.isNaN(base) && !warned && game?.world ) {
    warned = true;
    console.warn("moinen-sync | game.world.lastPlayed is not a date: the server clock is unknown (leases will not be claimed)");
  }
  return base + up;
}

function settingsIO(g, game) {
  const split = (key) => { const i = String(key).indexOf("."); return [key.slice(0, i), key.slice(i + 1)]; };
  const conf = (key) => game.settings?.settings?.get(key) ?? null;
  const listeners = new Set();
  let wired = false;
  const fire = (key, info) => { for ( const fn of [...listeners] ) { try { fn(key, info); } catch ( e ) { console.warn("moinen-sync | settings listener", e); } } };
  const wire = () => {
    if ( wired ) return;
    wired = true;
    g.Hooks.on("clientSettingChanged", (key, value, options) => fire(key, { source: "client", options }));
    g.Hooks.on("createSetting", (doc, options, userId) => fire(doc.key, { source: "world", options, userId }));
    g.Hooks.on("deleteSetting", (doc, options, userId) => fire(doc.key, { source: "world", options, userId }));
    g.Hooks.on("updateSetting", (doc, changed, options, userId) => { if ( changed && "value" in changed ) fire(doc.key, { source: "world", options, userId }); });
    g.addEventListener?.("storage", (e) => { if ( e.key && (!e.storageArea || e.storageArea === g.localStorage) ) fire(e.key, { source: "storage" }); });
  };
  return {
    scope: (key) => conf(key)?.scope ?? null,
    get: (key) => game.settings.get(...split(key)),
    exists: (key) => {
      const c = conf(key);
      if ( !c ) return false;
      if ( c.scope === "client" ) return g.localStorage?.getItem(key) != null;
      return !!game.settings.storage.get("world")?.getSetting?.(key, c.scope === "user" ? game.userId : null);
    },
    set: (key, value, options) => game.settings.set(...split(key), value, options),
    refresh: (key) => refreshWorld(g, game, key, conf(key)),
    onChange: (fn) => { wire(); listeners.add(fn); return () => listeners.delete(fn); }
  };
}

// D90 (0.2.5): a stale page (D19) re-reads one world setting and replays what it missed. The read: a "get" through the
// document backend (client/data/client-backend.mjs:37-43 [K]: SocketInterface "modifyDocument" with action "get", answered
// to this socket only, never broadcast: common/abstract/backend.mjs:46-51 [K]; the server runs `find(query)` on the world's
// Setting store: dist/database/backend/server-backend.mjs _getDocuments [K]). The replay: the difference (settingDiff) is
// handed to the socket's own "modifyDocument" listeners as the broadcast it would have been (client-backend.mjs:596-599 [K]:
// the listener that applies every broadcast), so Foundry updates the WorldSettings collection, calls Setting#_onCreate /
// _onUpdate (the module's registered onChange) and the create/update/deleteSetting hooks exactly as for a live broadcast
// (client-backend.mjs #handleCreate/Update/DeleteDocuments). The operation carries `msRefresh: true`; no timestamp (the
// user's activity time is not touched). Afterwards the copy is checked against what the server said.
async function refreshWorld(g, game, key, c) {
  if ( !c ) return false;
  if ( c.scope === "client" ) return true;
  const cls = g.CONFIG?.Setting?.documentClass;
  const col = game.settings?.storage?.get("world");
  const fns = game.socket?.listeners?.("modifyDocument") ?? [];
  if ( !cls?.database || !col || !fns.length ) return false;
  const user = c.scope === "user" ? game.userId : null;
  const mine = (d) => d.key === key && (d.user ?? null) === user;
  const row = (src) => ({ _id: src._id, value: src.value, mt: src._stats?.modifiedTime, src });
  const before = serverEpoch(game);
  const got = await cls.database.get(cls, { query: { key } });
  const server = (got ?? []).map((d) => d?._source ?? d).filter(mine).map(row);
  const local = col.contents.map((d) => d._source).filter(mine).map(row);
  const diff = settingDiff(local, server, { before });
  const clone = (x) => g.foundry.utils.deepClone(x);
  const replay = (action, result, userId) => {
    const operation = { action, modifiedTime: Date.now(), render: true, msRefresh: true };
    if ( action === "update" ) Object.assign(operation, { diff: true, recursive: true });
    const response = { type: "Setting", action, operation, result, userId: userId ?? null, broadcast: true };
    for ( const fn of fns ) { try { fn(response); } catch ( e ) { console.warn("moinen-sync | refresh replay", e); } }
  };
  for ( const d of diff.create ) replay("create", [clone(d.src)], d.src._stats?.lastModifiedBy);
  for ( const d of diff.update ) replay("update", [{ _id: d._id, value: d.value, _stats: clone(d.src._stats) }], d.src._stats?.lastModifiedBy);
  if ( diff.remove.length ) replay("delete", diff.remove.map((d) => d._id), null);
  if ( !diff.create.length && !diff.update.length && !diff.remove.length ) return true;
  // the handlers are async (a few awaits before the collection changes): wait until the copy matches; microtasks first
  // (a hidden tab's timers are throttled to ~1 s), then timers, at most ~1 s
  const matches = () => server.every((s) => {
    const l = col.get(s._id)?._source;
    return !!l && (l.value === s.value || Number(l._stats?.modifiedTime) > Number(s.mt));
  }) && diff.remove.every((d) => !col.has(d._id));
  for ( let i = 0; i < 200 && !matches(); i++ ) await null;
  for ( let i = 0; i < 40 && !matches(); i++ ) await new Promise((r) => setTimeout(r, 25));
  return matches();
}
