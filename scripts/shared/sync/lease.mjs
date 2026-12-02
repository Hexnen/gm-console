// S7 `lease`: exclusivity for a long task that any client may run (sync-primitives.md §4 S7; pattern P3). Generalises IPU
// tactics/store.mjs claim, session/store commit, chargen/apply lock and ai-gen batch/record.mjs claimLease. Use it only where
// the work cannot go to one writer (S2 + S3), e.g. a paid batch a GM runs with their own API key [D?, Dodatek B 5].
//
//   const l = S.lease(doc, path, {ttl = 60000, settleMs = 1000, writeMs = WRITE_MS})
//   await l.claim()     -> true when this PAGE holds it: read; when free (or ours), write {page, user, until, gen, born}, wait
//                          settleMs, read back: ours only if the record is still exactly ours (two claims at once: the later
//                          write wins on the server, F4, and both claimers read the same winner back)
//   await l.renew()     -> false when it is no longer ours (somebody took it after it lapsed)
//   await l.release()   deletes the record when it is ours
//   await l.check()     -> held(), decided on a copy made current NOW (0.2.7 D111): the fence before work that must not run
//                          twice (a thawed tab may run its overdue timers before the messages it missed)
//   l.held()            ours and not expired (local copy, no waiting; false in doubt: 0.2.7 D110, below)
//   l.fence()           our gen while held, else null: put it into the task's writes; readers call l.accepts(gen) and
//                       ignore state written under an older gen (advisory fencing: the server has no CAS, F4)
//   l.current()         {rec, live} as this client sees it
//
// `doc`: a Document / UUID (io.doc) or any {read(), update(changes, options), refresh?()}. refresh() -> Promise<boolean>: re-read
// the document from the server and replay what this page's copy lacks (a world setting: io.settings.refresh, D90).
//
// A lease record is live only while ALL hold (else anybody may take it):
//   - until > server time (io.serverNow(): server EPOCH ms, D51; never Date.now() of this or another computer: bughunt R4-32),
//     and until is not further ahead than 2*ttl + FUTURE_SLACK_MS (else it was written under another clock, e.g. by a server
//     whose wall clock went back between boots: such a record could block for hours);
//   - its user is active (F12 [K]);
//   - when it is a page of THIS user: that page answers the S1 protocol (it is this page or a known sibling) AND, when the
//     record carries `born`, it is that page's current incarnation (D110). A page of another user cannot be pinged (S1 talks
//     only to its own user): its lease lives until `until` or until its user leaves. That is what R5-01/R5-04 (a dead lead
//     kept the lease) needed for the common case: one GM, two tabs.
// In doubt a page does not take the lease: the task waits for ttl. Server time unknown (serverNow() NaN, e.g. before
// game.time synced, D51): claim() and renew() return false and write nothing, held() is false, current().live is true.
//
// 0.2.7 (sync-primitives.md §21, P20): a decision on a copy that may be old is not a decision.
//   - D110 incarnation: the record carries `born` = page.incarnation() of the claiming page (the load time its siblings know;
//     it changes when the page rejoins: a reconnect, D19, or a sibling declared it gone, D3). A record of an older incarnation
//     is not live for anybody, the page itself included: a page that rejoined has lost its leases (its siblings may have taken
//     over meanwhile) and claims again (new gen). held() is false from the moment the page rejoins, before its copy catches
//     up, and while the socket is down (io.online). A record without `born` (0.2.6 and older) is judged as before.
//   - D111 current copy: claim, renew, release and check first make the copy current: doc.refresh() when the handle has one,
//     else page.heard() (a round trip on the page's socket: every broadcast sent before it has been handled); a stale page
//     (D19) without refresh has lost broadcasts for good and refuses. Offline, no answer within REFRESH_MS, or the
//     incarnation changed during the round trip: false, nothing written. From that decision to the write nothing waits on a
//     timer (D20). held() trusts the copy only within the socket epoch (page.epoch) in which the lease was last verified.
//   - D112 write timeout: a lease write with no answer for writeMs gives up (F18): claim/renew/release resolve false and the
//     lease's queue moves on. A claim whose write may still land keeps it as `mine`: if it lands it is ours (the next claim
//     renews it), never an orphan of this page that blocks everybody for ttl.
import { WRITE_MS, timed } from "./doc-write.mjs";

export const TTL_MS = 60000;
export const SETTLE_MS = 1000;
export const FUTURE_SLACK_MS = 5000;
export const REFRESH_MS = 5000;   // D111: a refresh / round trip with no answer (F18) gives up: the operation answers false

export function createLeases({ io, page, docWrite }) {
  const log = (kind, extra) => io.trace?.push({ page: page.id, kind: `lease.${kind}`, ...extra });
  const serverNow = () => { const t = typeof io.serverNow === "function" ? io.serverNow() : io.now(); return typeof t === "number" ? t : NaN; };
  const known = (t) => Number.isFinite(t);
  const pause = (ms) => new Promise((r) => io.setTimer(r, ms));
  const getPath = (o, p) => String(p).split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
  const online = () => typeof io.online !== "function" || io.online();
  // D110: a page object without incarnation() (a module's own stub page) writes and checks no `born`: the 0.2.6 rule
  const inc = () => (typeof page.incarnation === "function" ? page.incarnation() : undefined);
  const epoch = () => (typeof page.epoch === "function" ? page.epoch() : 0);
  const hasBorn = (rec) => rec?.born !== undefined && rec?.born !== null;

  function liveRec(rec, ttl, now = serverNow()) {
    if ( !rec || typeof rec !== "object" || typeof rec.page !== "string" ) return false;
    if ( known(now) ) {   // unknown time: in doubt the record is live (nobody takes it)
      const until = Number(rec.until);
      if ( !(until > now) ) return false;
      if ( until - now > 2 * ttl + FUTURE_SLACK_MS ) return false;
    }
    if ( rec.user !== io.userId && !io.user(rec.user)?.active ) return false;
    if ( rec.user === io.userId ) {
      if ( rec.page === page.id ) {
        // D110: written by an older incarnation of this page (it rejoined since): its siblings may already have taken over
        if ( hasBorn(rec) && inc() !== undefined && Number(rec.born) !== inc() ) return false;
      } else {
        const peer = page.peers().find((p) => p.id === rec.page);
        if ( !peer ) return false;
        if ( hasBorn(rec) && Number(rec.born) !== Number(peer.born) ) return false;   // D110: that sibling rejoined since
      }
    }
    return true;
  }

  /** D111: make this page's copy of the document current, or say it cannot. -> Promise<boolean> */
  async function fresh(h) {
    if ( !online() ) return false;
    const before = inc();
    let ok = false, t;
    const guard = new Promise((r) => { t = io.setTimer(() => r(false), REFRESH_MS); });
    try {
      let p;
      if ( typeof h.refresh === "function" ) p = Promise.resolve().then(() => h.refresh());
      else if ( page.stale?.() ) p = Promise.resolve(false);   // D19: what it missed is gone, and nothing re-reads it
      else if ( typeof page.heard === "function" ) p = Promise.resolve().then(() => page.heard());
      else p = Promise.resolve(true);
      ok = (await Promise.race([p.then((v) => v === true, () => false), guard])) === true;
    } finally { io.clearTimer(t); }
    return ok && online() && inc() === before;
  }

  return function lease(doc, path, { ttl = TTL_MS, settleMs = SETTLE_MS, writeMs = WRITE_MS } = {}) {
    const h = typeof doc?.read === "function" ? doc : io.doc(doc);
    if ( !h ) throw new Error("moinen-sync: lease needs a document");
    const read = () => getPath(h.read(), path) ?? null;
    let mine = null;      // the record this page wrote last + the socket epoch in which it was last verified (D110)
    let chain = Promise.resolve();
    const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
    const ours = (rec) => !!rec && !!mine && rec.page === page.id && Number(rec.gen) === mine.gen
      && (!hasBorn(rec) || !hasBorn(mine) || Number(rec.born) === Number(mine.born));
    const verified = () => !!mine && mine.epoch === epoch() && (!hasBorn(mine) || Number(mine.born) === inc());
    const write = (next, stored) => timed(docWrite.patch(h, path, next, stored === undefined ? {} : { stored }),
      { ms: writeMs, setTimer: io.setTimer, clearTimer: io.clearTimer });
    const failed = (what, e) => { log("fail", { path, what, error: String(e?.message ?? e) }); return false; };

    const l = {
      current: () => { const rec = read(); return { rec, live: liveRec(rec, ttl) }; },
      held: () => {
        if ( !online() || !verified() ) return false;
        const rec = read();
        return ours(rec) && Number(rec.until) > serverNow();
      },
      fence: () => (l.held() ? mine.gen : null),
      accepts: (gen) => { const rec = read(); return Number(gen) >= (Number(rec?.gen) || 0); },

      check: () => serial(async () => {
        if ( !mine ) return false;
        if ( !(await fresh(h)) ) { log("doubt", { path, what: "check" }); return false; }
        const cur = read();
        if ( !ours(cur) || !liveRec(cur, ttl) ) { mine = null; log("gone", { path }); return false; }
        mine = { ...mine, epoch: epoch() };
        return l.held();
      }),

      claim: () => serial(async () => {
        await page.acting();   // the settle window: this page knows its siblings before it judges a sibling's lease
        if ( !known(serverNow()) ) { log("noclock", { path }); return false; }
        if ( !(await fresh(h)) ) { log("doubt", { path, what: "claim" }); return false; }
        const now = serverNow();
        const cur = read();
        if ( ours(cur) && liveRec(cur, ttl, now) ) return renewNow(true);
        if ( liveRec(cur, ttl, now) ) { log("busy", { path, holder: cur.page }); return false; }
        const next = { page: page.id, user: io.userId, until: now + ttl, gen: (Number(cur?.gen) || 0) + 1 };
        const born = inc();
        if ( born !== undefined ) next.born = born;
        mine = { ...next, epoch: epoch() };
        try { await write(next); }
        catch ( e ) {
          // D112: no answer: it may still land (then it is ours, and the next claim renews it); refused: not ours
          if ( String(e?.message ?? e) !== "writeTimeout" ) mine = null;
          return failed("claim", e);
        }
        await pause(settleMs);   // a parallel claim's write reaches every client within this (last write wins on the server)
        const won = ours(read()) && verified();
        log(won ? "claim" : "lost", { path, gen: next.gen });
        if ( !won ) mine = null;
        return won;
      }),

      renew: () => serial(() => renewNow(false)),

      release: () => serial(async () => {
        if ( !mine ) return false;
        // D111: never delete from a copy that may be old (it could hold a sibling's newer lease): in doubt it lapses
        if ( !(await fresh(h)) ) { log("doubt", { path, what: "release" }); return false; }
        const cur = read();
        if ( !ours(cur) ) { mine = null; return false; }
        mine = null;
        try { await write(undefined, cur); } catch ( e ) { return failed("release", e); }
        log("release", { path });
        return true;
      })
    };

    async function renewNow(isFresh) {
      if ( !known(serverNow()) ) { log("noclock", { path }); return false; }   // cannot extend; the record stays as it is
      if ( !mine ) return false;
      if ( !isFresh && !(await fresh(h)) ) { log("doubt", { path, what: "renew" }); return false; }
      const now = serverNow();
      const cur = read();
      if ( !ours(cur) || !liveRec(cur, ttl, now) ) { mine = null; return false; }
      const next = { ...cur, until: now + ttl };
      try { await write(next, cur); } catch ( e ) { return failed("renew", e); }
      mine = { ...next, gen: Number(next.gen), epoch: epoch() };
      return true;
    }
    return l;
  };
}
