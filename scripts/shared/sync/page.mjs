// S1 `page`: the identity of this page load and the one acting page of this user (sync-primitives.md §4 S1).
//
//   page.id                  random id of this load
//   page.prevId              id of the previous load of this browser tab (sessionStorage), or null; a duplicated tab gets the
//                            original's id here while the original is still alive (F13 [W]), so never treat prevId as "dead"
//   page.born                load time (ms)
//   page.acting()            Promise<boolean>: the one acting page of this user (waits for the settle window and, in
//                            Foundry, the "ready" hook: library 0.2.3 D82)
//   page.actingNow()         the last decision, no waiting (false during the settle window: in doubt, do nothing)
//   page.peers()             [{id, born, stale?, joining?, settling?}] known sibling pages of the same user (joining: still
//                            loading, D82; settling: loaded but not yet answering in time, ranks after the others, D87)
//   page.stale()             reconnected since load (D19): its copy of the world may lack broadcasts it missed; ranks last
//   page.epoch()             how many times the socket reconnected since load (rpc: records heard before a cut are incomplete)
//   page.incarnation()       this page's load time AS ITS SIBLINGS SEE IT (peers()[i].born on their side): changes when the page
//                            rejoins (reconnect, D19; declared gone by a sibling, D3; back from the page cache). 0.2.7 D110
//   page.heard()             Promise<boolean>: this page's own mark came back (D80): everything the server sent to it before
//                            the call has been handled, whatever order a thawed tab runs its backlog in. false: it cannot hear
//                            itself within PING_MS (cut off, frozen again). 0.2.7 D111
//   page.onChange(fn)        fn({acting, peers}) when the acting state or the page set changed; returns off()
//   page.silentUnlessActing(timeout)  for CONFIG.queries handlers (S3): a sibling never answers before the asker's timeout
//   page.confirm()           Promise<boolean>: still the acting page, checked NOW with a round trip to every sibling, and the
//                            socket is connected (io.online). For work that must not run twice (rpc takeover, stage 1b D17)
//   page.mark(options)       {...options, msPage: page.id}: tag a document operation (F7) so this page knows its own echo
//   page.isOwn(options)      the echo of this page's own operation? (by page, never by user id: bughunt R3-62, R5-16)
//
// io: see foundry-io.mjs (Foundry) and test/sim.mjs (node). Without a socket (io.socket null) this page always acts.
import { PageElection, QUIET } from "./election.mjs";

export const SESSION_KEY = "moinen-sync.page";
export const OPTION_KEY = "msPage";

export function createPage(io, { channel, settleMs, pingMs, watchMs, quiet } = {}) {
  const id = io.randomID(16);
  const born = io.now();
  let prevId = null;
  try { prevId = io.session?.get(SESSION_KEY) ?? null; io.session?.set(SESSION_KEY, id); } catch {}
  const listeners = new Set();
  const notify = (state) => {
    for ( const fn of [...listeners] ) { try { fn(state); } catch ( e ) { console.warn("moinen-sync | page listener", e); } }
  };

  const page = {
    id, prevId, born, channel: channel ?? null,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    mark(options = {}) { return { ...options, [OPTION_KEY]: id }; },
    isOwn(options) { return !!options && options[OPTION_KEY] === id; },
    async silentUnlessActing(timeout) {
      if ( await page.acting() ) return;
      const ms = (Number(timeout) > 0 ? Number(timeout) : 8000) + 2000;
      await new Promise((r) => io.setTimer(r, ms));
      throw new Error("otherTab");
    }
  };

  if ( !io.socket || !channel ) {
    // node, tests without a socket, or a page with no carrier module: alone by definition
    Object.assign(page, {
      acting: () => Promise.resolve(true), actingNow: () => true, confirm: () => Promise.resolve(true), peers: () => [], stale: () => false, epoch: () => 0,
      incarnation: () => born, heard: () => Promise.resolve(true), election: null, stop() {}
    });
    return page;
  }

  const bc = io.broadcastChannel?.(`${SESSION_KEY}.${io.userId}`) ?? null;   // faster bye between tabs of one browser (F13 [W])
  const el = new PageElection({
    id, prevId, born, user: io.userId,
    emit: (m) => {
      io.socket.emit(channel, m, { recipients: [io.userId] });   // F3 [K]: every socket of this user, own echo dropped by id
      if ( m.t === "bye" ) { try { bc?.post(m); } catch {} }
    },
    now: io.now, setTimer: io.setTimer, clearTimer: io.clearTimer, settleMs, pingMs, watchMs, trace: io.trace,
    onChange: notify, waitLoad: typeof io.ready === "function",
    // D87: a page with a "ready" (Foundry) settles after it before it outranks a working sibling; quiet: null switches it off
    quiet: quiet !== undefined ? quiet : (typeof io.ready === "function" ? QUIET : null)
  });
  io.socket.on(channel, (m, senderId) => { if ( m?.ms === "page" ) el.receive(m, senderId); });
  bc?.on((m) => { if ( m?.ms === "page" && m.t === "bye" ) el.receive(m, m.user, { local: true }); });   // same browser = same origin
  io.onConnect?.(() => el.reconnected());
  io.onPageHide?.(() => el.bye());   // also when the page may go to the page cache: frozen pages answer nothing

  io.onPageShow?.((persisted) => { if ( persisted ) el.shown(); });
  // F12 [K]: another user (dis)connected. Not a sibling signal (none exists), but a cheap moment to re-check.
  io.hooks?.on("userConnected", () => { if ( el.decided ) el.resolve(); });

  Object.assign(page, {
    election: el,
    acting: () => el.acting(),
    actingNow: () => el.actingNow(),
    // cut off (F14 [W]): whatever runs now may land later out of order (socket.io's send buffer) or never; wait instead
    confirm: () => (io.online && !io.online() ? Promise.resolve(false) : el.confirm()),
    peers: () => el.list(),
    stale: () => el.stale,
    epoch: () => el.connects,
    incarnation: () => el.born,
    heard: () => (io.online && !io.online() ? Promise.resolve(false) : el.heard()),
    stop: () => { el.stop(); try { bc?.close?.(); } catch {} }
  });
  el.start();
  // D82: the page leads nobody until Foundry's "ready" (a loading page is busy for seconds and cannot answer a ping)
  if ( typeof io.ready === "function" ) io.ready(() => el.markLoaded());
  return page;
}
