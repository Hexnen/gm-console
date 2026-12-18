// S4 `bus`: one router on a module's socket (sync-primitives.md §4 S4).
//
//   bus.on(type, fn, {from = "any" | "gm" | "sameUser", schema, rate})  fn(body, {sender, page, born}); returns off()
//        schema(body, ctx) => clean body, or null/undefined to drop (sanitiser, pattern: pixel-vfx SANITIZERS)
//        rate {n, ms}: at most n messages of this type per sender user per ms window, the rest dropped
//   bus.emit(type, body, {to = "all" | "gms" | [userId] | {user, page}, self = false})
//        "all": every other socket (F3: the sender's socket excluded, the sender's sibling pages INCLUDED)
//        self: also run this page's own handlers (the sender plays its effect locally; the server never echoes a broadcast)
//   bus.hello(type, provider)   late joiners (P9): a page that starts sends one "hello"; on every other page provider({sender,
//        page}) returns the current state (or undefined to stay silent, e.g. not the role holder); it goes to that one page as
//        an ordinary `type` message. Returns off().
//   bus.requestState()          send the hello again (also done after a socket reconnect)
//
// Envelope { ms: "bus", t, page, boot, n, to?, body }. The page's own messages are dropped by page id, never by user id (a
// sibling page of the same user is somebody else: bughunt R3-62, R5-16). `n` numbers the sender page's messages: a repeat is
// dropped, because Foundry REPLAYS every socket event that arrived between connect and "ready" [K] client/game.mjs:506 (prependAny
// buffer) + :1967-2001 (applyBufferedSocketEvents just before "ready"), so a listener added in init sees those events twice.
// Foundry facts: F3 [K] dist/server/sockets.mjs handleCustomSocket (see election.mjs); the socket needs `"socket": true` in the
// module manifest (dist/packages/package.mjs registerCustomSocket returns without it). The server does not validate payloads
// and messages are not guaranteed (F14 [W]): anything that must survive lives in a document; the bus carries momentary effects
// and "read the document" signals.

export const HELLO = "ms:hello";

export function createBus({ io, page, channel }) {
  const handlers = new Map();   // type -> Set of { fn, from, schema, rate, hits: Map(sender -> [times]) }
  const providers = new Map();  // type -> Set of provider
  const log = (kind, extra) => io.trace?.push({ page: page.id, kind: `bus.${kind}`, ...extra });
  const isGM = (id) => !!io.user(id)?.isGM;
  let seq = 0;
  const recent = new Map();     // sender page -> Set of n already handled (bounded)
  const repeat = (pg, n) => {
    if ( typeof pg !== "string" || !Number.isFinite(n) ) return false;
    let s = recent.get(pg);
    if ( !s ) { s = new Set(); recent.set(pg, s); if ( recent.size > 200 ) recent.delete(recent.keys().next().value); }
    if ( s.has(n) ) return true;
    s.add(n);
    if ( s.size > 200 ) s.delete(s.values().next().value);
    return false;
  };

  function dispatch(t, body, ctx) {
    for ( const h of [...(handlers.get(t) ?? [])] ) {
      if ( h.from === "gm" && !isGM(ctx.sender) ) { log("drop", { t, why: "from", sender: ctx.sender }); continue; }
      if ( h.from === "sameUser" && ctx.sender !== io.userId ) { log("drop", { t, why: "from", sender: ctx.sender }); continue; }
      if ( h.rate ) {
        const now = io.now(), win = h.hits.get(ctx.sender)?.filter((x) => now - x < h.rate.ms) ?? [];
        if ( win.length >= h.rate.n ) { h.hits.set(ctx.sender, win); log("drop", { t, why: "rate", sender: ctx.sender }); continue; }
        win.push(now);
        h.hits.set(ctx.sender, win);
      }
      let clean = body;
      if ( h.schema ) {
        try { clean = h.schema(body, ctx); } catch { clean = null; }
        if ( clean == null ) { log("drop", { t, why: "schema", sender: ctx.sender }); continue; }
      }
      try { h.fn(clean, ctx); } catch ( e ) { console.warn(`moinen-sync | bus ${t}`, e); }
    }
  }

  function send(t, body, to) {
    const env = { ms: "bus", t, page: page.id, boot: page.born, n: ++seq, body };
    let recipients = null;
    if ( to === "gms" ) recipients = io.users().filter((u) => u.active && u.isGM).map((u) => u.id);
    else if ( Array.isArray(to) ) recipients = [...to];
    else if ( to && typeof to === "object" ) { recipients = [to.user]; env.to = to.page; }
    else if ( to !== undefined && to !== "all" ) throw new Error(`moinen-sync: bad bus target ${String(to)}`);
    if ( recipients && !recipients.length ) return;
    if ( !io.socket ) return;
    io.socket.emit(channel, env, recipients ? { recipients } : undefined);
    log("emit", { t, to: recipients ?? "all" });
  }

  function onMessage(msg, senderId) {
    if ( !msg || typeof msg !== "object" || msg.ms !== "bus" || typeof msg.t !== "string" ) return;
    if ( msg.page === page.id ) return;                       // own page (recipients may include this socket: F3)
    if ( msg.to !== undefined && msg.to !== page.id ) return; // addressed to a sibling page of this user
    if ( repeat(msg.page, Number(msg.n)) ) { log("drop", { t: msg.t, why: "repeat", sender: senderId }); return; }
    const ctx = { sender: senderId, page: typeof msg.page === "string" ? msg.page : null, born: Number(msg.boot) || null };
    if ( msg.t === HELLO ) {
      for ( const [t, set] of providers ) for ( const p of [...set] ) {
        let state;
        try { state = p(ctx); } catch ( e ) { console.warn(`moinen-sync | bus hello ${t}`, e); }
        if ( state !== undefined && ctx.page ) send(t, state, { user: senderId, page: ctx.page });
      }
      return;
    }
    log("recv", { t: msg.t, sender: senderId });
    dispatch(msg.t, msg.body, ctx);
  }

  if ( io.socket ) io.socket.on(channel, onMessage);
  io.onConnect?.(() => bus.requestState());
  const bus = {
    channel,
    on(type, fn, { from = "any", schema = null, rate = null } = {}) {
      if ( !["any", "gm", "sameUser"].includes(from) ) throw new Error(`moinen-sync: bad bus "from" ${from}`);
      const h = { fn, from, schema, rate, hits: new Map() };
      if ( !handlers.has(type) ) handlers.set(type, new Set());
      handlers.get(type).add(h);
      return () => handlers.get(type)?.delete(h);
    },
    emit(type, body, { to = "all", self = false } = {}) {
      if ( type === HELLO ) throw new Error("moinen-sync: reserved bus type");
      send(type, body, to);
      if ( self ) dispatch(type, body, { sender: io.userId, page: page.id, born: page.born, self: true });
    },
    hello(type, provider) {
      if ( !providers.has(type) ) providers.set(type, new Set());
      providers.get(type).add(provider);
      return () => providers.get(type)?.delete(provider);
    },
    requestState() { if ( providers.size || handlers.size ) send(HELLO, null, "all"); }
  };
  // the late joiner's hello goes out once handlers can exist (Foundry: at "ready"; elsewhere on the next tick).
  // After `bus` exists: a module whose first sync() comes after "ready" gets io.ready called at once.
  if ( io.ready ) io.ready(() => bus.requestState()); else io.setTimer(() => bus.requestState(), 0);
  return bus;
}
