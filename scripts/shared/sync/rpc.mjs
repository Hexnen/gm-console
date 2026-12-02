// S3 `rpc`: a request to the role holder over CONFIG.queries (sync-primitives.md §4 S3). One shape for TH writer.mjs,
// show-writer.mjs, expr/expressions.mjs and the IPU relays.
//
//   rpc.handle(name, fn, {role, auth, queue = true, idempotent = false, prepare})   register on EVERY client in init.
//        fn(data, {sender, requestId, page, local}) => result. queue: false runs fn at once instead of in the role's queue
//        (still once per requestId, the role re-checked): for a handler that waits on its own (a per-user throttle) and
//        serialises its writes itself, so one caller's wait never holds up others. auth(sender: User, data) => boolean, run on
//        the receiver; sender comes from the server. idempotent: running it twice does no harm (a set, not an add): only then
//        may a request run again after a page or holder change left it unclear whether it ran (see "Takeover" below).
//        prepare(data, ctx): async waits that must come BEFORE the acting check (worldStore: Foundry ready, the hand-over
//        settle). fn itself should not wait on timers between reading and writing: a page frozen there may have been
//        replaced meanwhile (D20: the acting check right before fn is the fence).
//   rpc.ask(name, data, {role, timeout = 8000, retries = 1, fallbackLocal = false}) => result
//
// Foundry facts (verified, v14 build 363):
//   F2 [K] client/documents/user.mjs:289-322 User#query: throws when the name is not in CONFIG.queries or the caller lacks
//          QUERY_USER, and when the target is not active; then emits "userQuery". dist/components/activity.mjs (#o): the server
//          checks QUERY_USER again, then sends to EVERY socket of the target user (`n.sockets.forEach`, with `timeout(d)` when a
//          timeout is given); the first answer (or the first socket's timeout) wins, later ones are dropped; the query is
//          rejected when the ASKER disconnects. With no socket of the target left the promise never settles: ask() therefore
//          keeps its own guard timer (timeout + GUARD_MS).
//   F2 [K] client/documents/collections/users.mjs:218-241 #handleUserQuery: handler(queryData, {timeout, user}) where `user` is
//          game.users.get(senderId) (server-stamped); a throw becomes {status:"rejected", reason: e.message}: only the MESSAGE
//          crosses the wire, so errors are plain codes.
//   QUERY_USER: common/constants.mjs:1405 defaultRole PLAYER [K] (doc said [W]): players may ask by default.
//
// Error codes (Error#message): notPermitted, notWriter, noWriter, timeout, otherTab, badRequest, notRegistered, interrupted,
// or the handler's own.
// D31 (0.2.1): while a query is out at ANOTHER user, ask() watches that user: when it is no longer active (its only page crashed
// or closed) and the role moved on, ask() stops waiting at once instead of at the timeout (F17: Foundry would leave the query
// open): an idempotent request is asked again at the new holder (same requestId), any other rejects "interrupted".
//
// Takeover (stage 1b, D17). Every page of the holder user gets the query (F2); the acting page runs it. A sibling does not
// stay silent for the whole window any more: it waits until it becomes the acting page (the acting page crashed, reloaded,
// or closed) or the window (timeout + SILENT_MS) ends. The pages of the holder user tell each other, on the S1 channel and
// only to their own user, "run <key>" right before a remote request starts and "ran <key> <result>" when it ended. A page
// that takes a request over:
//   - "ran" seen: answers with that result (the old page's answer was lost), runs nothing;
//   - "run" seen without "ran": the old page started it and died or froze mid-way: an idempotent handler runs again, any
//     other answers "interrupted" (it may or may not have happened: never twice);
//   - nothing seen: the old page never started it: runs it.
//   - this page's socket reconnected since the request came in: a "run" may have been lost while it was cut off (F18),
//     so it counts as seen ("interrupted" unless idempotent).
// Before a remote request starts, the page re-checks with a round trip that it still acts (page.confirm()): a page that was
// frozen or cut off learns there that a sibling took over, so the two never both run one request.
// Without the S1 channel (no carrier module, node stubs) the old rule stays: a sibling is silent until the window ends.
// Delivery: at most once per requestId on one page (`seen`) and, for a non-idempotent handler, across the pages of the holder
// user (the run/ran records). Across a hand-over between USERS a request may still run on the old and the new holder only if
// it is idempotent (ask() retries a timeout at the new holder only then).

export const TIMEOUT_MS = 8000;
export const GUARD_MS = 3000;
export const HANDOVER_MS = 1000;
export const SILENT_MS = 2000;     // a sibling's window lasts the asker's timeout plus this
export const RECORD_MS = 60000;    // run/ran records of sibling pages are kept this long
const SEEN_MAX = 500;
const RECORD_MAX = 500;
const MOVED_MAX = 3;
const SKIP = Symbol("skip");

/** A rejection message -> one of our codes (socket.io's ack timeout says "operation has timed out"). */
export function codeOf(err) {
  const m = String(err?.message ?? err ?? "");
  if ( /^timeout$|timed out/i.test(m) ) return "timeout";   // socket.io: "operation has timed out"; not "writeTimeout"
  if ( /is not active|has disconnected/i.test(m) ) return "writerGone";
  return m;
}

export function createRpc({ io, page, roles, ns }) {
  const handlers = new Map();   // name -> { fn, role, auth, qname, queue, idempotent }
  const queues = new Map();     // role -> Promise chain (one queue per role: the holder serialises its work)
  const seen = new Map();       // `${senderId}:${requestId}` -> Promise of the first run on this page
  const records = new Map();    // `${senderId}:${requestId}` -> { at, run, ran: {ok, value, code} } from sibling pages
  const log = (kind, extra) => io.trace?.push({ page: page.id, kind: `rpc.${kind}`, ...extra });
  const qnameOf = (name) => `${ns}.${name}`;
  const fail = (code) => new Error(code);
  const pause = (ms) => new Promise((r) => io.setTimer(r, ms));
  // the takeover needs the S1 channel (siblings tell each other what ran); without it a sibling stays silent as before
  const channel = io.socket && page.channel && typeof page.confirm === "function" ? page.channel : null;

  function enqueue(role, fn) {
    const prev = queues.get(role) ?? Promise.resolve();
    const run = prev.then(fn);
    queues.set(role, run.catch(() => {}));
    return run;
  }

  function remember(key, run) {
    seen.set(key, run);
    run.catch((e) => { if ( e?.message === "notWriter" || e?.message === "otherTab" ) seen.delete(key); });   // not run: a retry may run it elsewhere
    while ( seen.size > SEEN_MAX ) seen.delete(seen.keys().next().value);
    return run;
  }

  /* ---------------- run/ran records between the pages of one user ---------------- */
  const record = (key) => {
    const now = io.now();
    for ( const [k, r] of records ) { if ( now - r.at > RECORD_MS || records.size > RECORD_MAX ) records.delete(k); else break; }
    let r = records.get(key);
    if ( !r ) { r = { at: now, run: false, ran: null }; records.set(key, r); }
    return r;
  };
  const announce = (t, key, extra = {}) => {
    if ( !channel ) return;
    try { io.socket.emit(channel, { ms: "rpc", ns, t, key, page: page.id, ...extra }, { recipients: [io.userId] }); }
    catch ( e ) { console.warn("moinen-sync | rpc announce", e); }
  };
  if ( channel ) {
    io.socket.on(channel, (m, senderId) => {
      if ( !m || m.ms !== "rpc" || m.ns !== ns || senderId !== io.userId || m.page === page.id || typeof m.key !== "string" ) return;
      const r = record(m.key);
      if ( m.t === "run" ) r.run = true;
      else if ( m.t === "ran" ) r.ran = { ok: !!m.ok, value: m.value, code: typeof m.code === "string" ? m.code : "failed" };
    });
  }

  /** Local run (the asker is this acting page): once per (sender, requestId), in the role's queue, the role re-checked. */
  function execLocal(name, entry, data, ctx) {
    const key = `${ctx.sender?.id ?? "?"}:${ctx.requestId}`;
    if ( seen.has(key) ) { log("repeat", { name, requestId: ctx.requestId }); return seen.get(key); }
    const body = async () => {
      // the holder may have changed while this waited (a higher-ranked GM connected): writing now would race the new holder
      if ( roles.holderId(entry.role) !== io.userId ) throw fail("notWriter");
      if ( entry.prepare ) {
        await entry.prepare(data, ctx);
        if ( roles.holderId(entry.role) !== io.userId ) throw fail("notWriter");
      }
      // D20: this page may have stopped acting while the request waited in the queue (frozen, cut off, a sibling took
      // over): then nothing ran here; ask() sends it to the acting page instead
      if ( channel && ctx.local && !(await page.confirm()) ) throw fail("otherTab");
      log("exec", { name, requestId: ctx.requestId, sender: ctx.sender?.id ?? null, local: !!ctx.local });
      return entry.fn(data, ctx);
    };
    return remember(key, entry.queue === false ? Promise.resolve().then(body) : enqueue(entry.role, body));
  }

  /** Wait until this page acts (confirmed) or the deadline passes (then false). Wakes on a page change and every pingMs.
   *  A change DURING the check (e.g. a tab that joined while the round trip ran: the round fails on the changed page set)
   *  wakes it too: it checks again at once instead of waiting for the next change (library 0.2.3, D85). */
  async function standby(deadline) {
    for ( ;; ) {
      let woke = false;
      const offWoke = page.onChange(() => { woke = true; });
      let ok;
      try { ok = (await page.acting()) && (await page.confirm()); } finally { offWoke(); }
      if ( ok ) return true;
      const left = deadline - io.now();
      if ( left <= 0 ) return false;
      if ( woke ) continue;
      await new Promise((resolve) => {
        let off = null;
        const t = io.setTimer(() => { off?.(); resolve(); }, Math.min(left, HANDOVER_MS * 2));
        off = page.onChange(() => { io.clearTimer(t); off?.(); resolve(); });
      });
    }
  }

  /** A query on this page: run it here when this page acts (or takes over), else stay silent until the window ends. */
  async function serveRemote(name, entry, data, ctx, key, deadline, epoch = 0) {
    for ( ;; ) {
      if ( !(await standby(deadline)) ) {
        log("silent", { name, requestId: ctx.requestId });
        throw fail("otherTab");   // the asker's own timeout has fired by now: nobody hears this
      }
      const body = async () => {
        if ( roles.holderId(entry.role) !== io.userId ) throw fail("notWriter");
        if ( entry.prepare ) {
          await entry.prepare(data, ctx);
          if ( roles.holderId(entry.role) !== io.userId ) throw fail("notWriter");
        }
        if ( !(await page.confirm()) ) return SKIP;   // lost the page role while queued: back to standby
        const r = records.get(key);
        if ( r?.ran ) {
          log("replay", { name, requestId: ctx.requestId });
          if ( r.ran.ok ) return r.ran.value;
          throw fail(r.ran.code);
        }
        // cut off since the request came in (property seed 1776): a sibling's "run" may have been lost on the way: unknown
        const cut = (page.epoch?.() ?? 0) !== epoch;
        if ( (r?.run || cut) && !entry.idempotent ) { log("interrupted", { name, requestId: ctx.requestId, cut }); throw fail("interrupted"); }
        announce("run", key);
        log("exec", { name, requestId: ctx.requestId, sender: ctx.sender?.id ?? null, local: false, again: !!r?.run });
        try {
          const value = await entry.fn(data, ctx);
          announce("ran", key, { ok: true, value });
          return value;
        } catch ( e ) {
          announce("ran", key, { ok: false, code: String(e?.message ?? e) });
          throw e;
        }
      };
      const out = await (entry.queue === false ? Promise.resolve().then(body) : enqueue(entry.role, body));
      if ( out !== SKIP ) return out;
    }
  }

  async function onQuery(name, payload, { user, timeout } = {}) {
    const entry = handlers.get(name);
    if ( !entry ) throw fail("notRegistered");
    if ( !payload || typeof payload !== "object" || typeof payload.requestId !== "string" || !payload.requestId ) throw fail("badRequest");
    if ( !user ) throw fail("notPermitted");
    if ( entry.auth && !entry.auth(user, payload.data) ) throw fail("notPermitted");
    if ( roles.holderId(entry.role) !== io.userId ) throw fail("notWriter");
    const ctx = { sender: user, requestId: payload.requestId, page: typeof payload.page === "string" ? payload.page : null, local: false };
    const epoch = page.epoch?.() ?? 0;   // the socket connection this request came in on
    if ( !channel ) {
      // every page of the holder user gets the query (F2): the siblings stay silent past the asker's timeout
      await page.silentUnlessActing(timeout);
      return execLocal(name, entry, payload.data, ctx);
    }
    const key = `${user.id}:${payload.requestId}`;
    if ( seen.has(key) ) { log("repeat", { name, requestId: payload.requestId }); return seen.get(key); }
    const deadline = io.now() + (Number(timeout) > 0 ? Number(timeout) : TIMEOUT_MS) + SILENT_MS;
    return remember(key, serveRemote(name, entry, payload.data, ctx, key, deadline, epoch));
  }

  function withGuard(promise, ms) {
    let timer;
    const guard = new Promise((_, reject) => { timer = io.setTimer(() => reject(fail("timeout")), ms); });
    return Promise.race([promise, guard]).finally(() => io.clearTimer(timer));
  }
  /** D31: reject "holderLeft" as soon as the asked user is no longer active (its only page crashed or closed): Foundry would
      leave the query open until its timeout (F17), a long handler timeout then means minutes of waiting for nothing. */
  function whileHolderStays(promise, role, holder) {
    if ( typeof roles.onChange !== "function" ) return promise;   // a stub role registry (tests)
    let off = null;
    const left = new Promise((_, reject) => {
      const check = () => { if ( !io.user(holder)?.active && roles.holderId(role) !== holder ) reject(fail("holderLeft")); };
      off = roles.onChange(role, check);
    });
    return Promise.race([promise, left]).finally(() => off?.());
  }
  // asks of this page reach the holder's queue in CALL order: page.acting() answers asynchronously and unevenly (a ping, the
  // settle window), so two asks of the holder's own page could otherwise overtake each other on the way to the local queue
  // (TH writer.mjs kept this order by hand: bughunt r5). Each acting check starts only after the previous one answered.
  let turns = Promise.resolve();
  const actingInOrder = () => {
    const turn = turns.then(() => page.acting());
    turns = turn.catch(() => false);
    return turn;
  };

  return {
    handle(name, fn, { role = "activeGM", auth = null, queue = true, idempotent = false, prepare = null } = {}) {
      if ( typeof fn !== "function" ) throw new Error("moinen-sync: rpc.handle needs a function");
      const qname = qnameOf(name);
      handlers.set(name, { fn, role, auth, qname, queue, idempotent: !!idempotent, prepare: typeof prepare === "function" ? prepare : null });
      io.registerQuery(qname, (payload, ctx) => onQuery(name, payload, ctx));
    },

    async ask(name, data, { role, timeout = TIMEOUT_MS, retries = 1, fallbackLocal = false } = {}) {
      const entry = handlers.get(name);
      if ( !entry ) throw fail("notRegistered");
      role ??= entry.role;
      const requestId = io.randomID(16);
      const self = io.user(io.userId);
      const local = (fallback) => {
        if ( entry.auth && !entry.auth(self, data) ) throw fail("notPermitted");
        return execLocal(name, { ...entry, role }, data, { sender: self, requestId, page: page.id, local: true, fallback });
      };
      const runFallback = () => {
        log("fallback", { name, requestId });
        return Promise.resolve(entry.fn(data, { sender: self, requestId, page: page.id, local: true, fallback: true }));
      };
      let tries = 0, waited = false, moved = 0, remote = false;
      for ( ;; ) {
        const holder = roles.holderId(role);
        if ( !holder ) {
          if ( fallbackLocal ) return runFallback();
          throw fail("noWriter");
        }
        try {
          if ( holder === io.userId && !remote ) {
            const acting = await actingInOrder();
            // D18: the holder changed while this page waited for its acting check: nothing was sent yet, start over
            if ( roles.holderId(role) !== holder && moved++ < MOVED_MAX ) { log("moved", { name, requestId, from: holder }); continue; }
            if ( acting && roles.holderId(role) === io.userId ) return await local(false);
          }
          // another user, or another page of mine: a query to myself reaches all my pages, only the acting one answers
          log("ask", { name, requestId, holder });
          const asked = withGuard(io.query(holder, entry.qname, { data, requestId, page: page.id }, { timeout }), timeout + GUARD_MS);
          return await (holder === io.userId ? asked : whileHolderStays(asked, role, holder));
        } catch ( e ) {
          const code = codeOf(e);
          // D31: the holder left while the request was out: it may or may not have run there; only an idempotent request is
          // asked again (at the new holder, same requestId), any other answers "interrupted" (never twice)
          if ( code === "holderLeft" ) {
            if ( entry.idempotent && tries < retries ) { tries++; log("holderLeft", { name, requestId, from: holder, retry: true }); continue; }
            log("holderLeft", { name, requestId, from: holder, retry: false });
            throw fail("interrupted");
          }
          // D20: this page stopped acting before the local run started: nothing ran; ask the acting page (same requestId)
          if ( code === "otherTab" && holder === io.userId && !remote ) { remote = true; log("reroute", { name, requestId }); continue; }
          if ( (code === "notWriter" || code === "writerGone") && tries < retries ) {
            // our view of the holder was a moment behind (a hand-over): ask the current one, same requestId
            if ( roles.holderId(role) === holder && !waited ) { waited = true; await pause(HANDOVER_MS); }
            if ( roles.holderId(role) !== holder ) { tries++; continue; }
          }
          // holder left mid-request: it may have run there; only an idempotent request may run again at the new holder
          if ( code === "timeout" && tries < retries && entry.idempotent && roles.holderId(role) !== holder ) { tries++; continue; }
          if ( code === "timeout" && fallbackLocal ) return runFallback();
          throw fail(code === "writerGone" ? "notWriter" : code);
        }
      }
    },

    /** handlers registered here (tests) */
    names() { return [...handlers.keys()]; }
  };
}
