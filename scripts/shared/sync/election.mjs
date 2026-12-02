// S1 core: one acting page per user (sync-primitives.md §4 S1). Generalised from moinens-talking-heads/scripts/tab-leader.mjs
// (TabElection), changed as little as possible. No Foundry globals: page.mjs wires it to a socket.
//
// Foundry facts it rests on (verified in v14 build 363):
//   F3 [K] dist/server/sockets.mjs handleCustomSocket: with `recipients: [userId]` the server sends to EVERY socket of that user,
//          the sender's own socket included; the third argument is the sender's user id, stamped by the server (trustworthy).
//          page.mjs sends with recipients = [own user], so only this user's pages hear the protocol; the own echo is dropped by id.
//   F12 [K] client/documents/collections/users.mjs #handleUserActivity: presence is per USER and a page never gets
//          `userConnected` for its own user ("if ( user.isSelf ) return" before the active check). Closing one of two pages gives
//          no event at all: liveness of sibling pages comes only from this protocol.
//
// Protocol (all messages { ms: "page", t, user, id, born, ... } between pages of ONE user):
//   hello {prev?, again?}  on start, after a socket reconnect, back from the page cache, and every WATCH_MS ("again": a lost
//                          message must not leave a page alone forever). `prev`: the id of the previous load of this browser tab
//                          (sessionStorage), sent so the siblings ping that page at once (a reload: it is gone; a duplicated
//                          tab: it is alive and answers). Never dropped on the hint alone (soundpads' duplicate-tab lesson).
//   here {to}              the answer to hello: the sender learns its siblings and their load times.
//   ping {to, nonce} / pong {to, nonce}   liveness; no pong within PING_MS (ping sent twice) = gone (crash, freeze, cut network).
//   bye                    pagehide (best effort; F13 [W]: not guaranteed on a crash).
//   gone {to, of}          "I declared your load `of` dead": a page that was frozen or cut off and speaks again with the same load time
//                          is told so and rejoins as a NEW page (load time = now). The role never flips back to it, so a stale
//                          leader cannot resume a duty that its sibling took over (bughunt R5-01/R5-04: a lease without liveness).
//                          A gone is also the sibling's answer to a ping from the declared page: that ping ends "alive" (D81).
//   mark {to: self, nonce} library 0.2.3 (D80): sent to the page's OWN id; only its own echo (F3: the sender's socket gets it too) counts.
//                          A ping without a pong is a death verdict only once the echo of a mark sent AFTER the deadline is back:
//                          everything the server sent to this page before it (the pong, the sibling's gone) has been handled
//                          then, whatever order a thawed page runs its overdue timers and its queued messages in. No echo
//                          within PING_MS: this page cannot hear itself (frozen again, or a cut it has not noticed): no verdict.
//   joining                library 0.2.3 (D82): every message of a page that is still loading (before its settle window ended AND
//                          Foundry's "ready") carries `joining: true`. A joining page leads nobody: an acting sibling keeps acting
//                          and never pings it for the lead; it takes the lead only once it is ready, after a round trip in
//                          which each ready sibling has heard so (D83).
//   settling               library 0.2.4 (D87): after "ready" a page may still be busy for many seconds (the modules' GPU
//                          warm-ups, the first canvas frames: on lane 20 ~13-27 s of near-continuous long tasks). Until its own
//                          mark comes back within QUIET.lagMs for QUIET.ms in a row (or QUIET.capMs after ready), its messages
//                          carry `settling: true` and it ranks after every page that is not settling: a working sibling keeps
//                          acting instead of handing the role to a page that cannot answer its pings. A settling page with no
//                          live non-settling sibling (the acting page crashed) leads at once: crash takeover is not slower.
// The acting page is the OLDEST live page (born, then id); a page opened or reloaded later never takes over.
// Stale pages (stage 1b D19) rank after every fresh one. A page is stale after a socket REconnect: Foundry does not reload
// it when the gap was under 5 s (client/game.mjs:530-536 [K]) and nothing resends the document and setting broadcasts it
// missed meanwhile (socket.io gives the new connection nothing of the old one [W]), so its copy of the world may be old
// until a reload. Its messages carry `stale: true`; it acts only when no fresh sibling is alive.
// Hidden pages answer at once: messages, not their (throttled) timers, carry liveness [W: browsers do not throttle socket events].
// Older copies (0.2.2 and before) send no `joining` and no mark: they count as ready, and they ignore both (a mark is addressed).

export const SETTLE_MS = 1500;
export const PING_MS = 2000;
export const WATCH_MS = 5000;
export const CONFIRM_MS = 250;
/** D87: the page settles once its own mark has come back within lagMs, every time, for ms in a row (probe every tickMs);
 *  at the latest capMs after "ready". lagMs = PING_MS / 2: a page that hears itself that fast answers a ping in time. */
export const QUIET = Object.freeze({ ms: 3000, lagMs: 1000, tickMs: 250, capMs: 30000 });

/** The acting page among [{id, born, stale, settling}]: a settled page before a settling one (D87), a fresh page before a stale
 *  one (stage 1b D19), then the oldest, ties by id. */
export function leaderOf(pages) {
  let best = null;
  const rank = (p) => (p.settling ? 2 : 0) + (p.stale ? 1 : 0);
  for ( const p of pages ) {
    if ( !best || rank(p) < rank(best) || (rank(p) === rank(best) && (p.born < best.born || (p.born === best.born && p.id < best.id))) ) best = p;
  }
  return best;
}

export class PageElection {
  /**
   * @param {object} o
   * @param {string} o.id         this page's random id (one per load)
   * @param {string|null} o.prevId the id of the previous load of this tab, if any
   * @param {number} o.born       this page's load time (ms)
   * @param {string} o.user       this page's user id
   * @param {Function} o.emit     (message) => void, to every page of this user (own echo is ignored)
   * @param {Function} [o.onChange] ({acting, peers}) after a decision that changed the acting state or the set of pages
   * @param {boolean} [o.waitLoad] the page is ready only after markLoaded() too (page.mjs: Foundry's "ready"); default: after
   *                               the settle window alone
   * @param {number} [o.deadMs]   D86: a pinged sibling is dead only after this long without an answer (default 2 * pingMs)
   * @param {object|null} [o.quiet] D87: {ms, lagMs, tickMs, capMs}: after ready the page settles first (QUIET); null: it does
   *                               not (ready = settled, as in 0.2.3)
   */
  constructor({ id, prevId = null, born, user, emit, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
    settleMs = SETTLE_MS, pingMs = PING_MS, watchMs = WATCH_MS, trace = null, onChange = () => {}, waitLoad = false, deadMs = null, quiet = null }) {
    Object.assign(this, { id, prevId, born, user, emit, now, setTimer, clearTimer, settleMs, pingMs, watchMs, trace, onChange, quiet });
    this.deadMs = deadMs ?? 2 * pingMs;   // D86: a busy page (a long task after ready) is slow, not dead
    this.peers = new Map();    // sibling id -> { born, seen, stale, ready }
    this.dropped = new Map();  // sibling id declared dead -> { born, at }
    this.pings = new Map();    // nonce -> done(alive)
    this.pingTo = new Map();   // nonce -> the pinged sibling's id
    this.helloAt = null;
    this.waiters = [];
    this.nonce = 0;
    this.current = false;      // the last decision
    this.decided = false;      // false until the first decision after the settle window
    this.ver = 0;              // bumped on every change of the page set
    this.dirty = true;         // the page set changed since the last onChange
    this.resolving = null;
    this.confirming = null;
    this.confirmed = null;     // {ver, at} of the last successful confirm()
    this.watch = null;
    this.stopped = false;
    this.stale = false;        // reconnected since load: its world copy may lack missed broadcasts (D19)
    this.connects = 0;         // socket reconnects since load: what was sent to this page in between is lost (F18)
    this.byeWait = new Map();  // sibling id -> when its fast (BroadcastChannel) bye came, until its socket bye follows
    this.settleDone = false;   // the settle window ended (its timer RAN: a busy loading page runs it late)
    this.loaded = !waitLoad;   // Foundry's "ready" (markLoaded)
    this.ready = false;        // both: the page may lead; until then its messages say `joining` (D82)
    this.settling = false;     // ready, but not yet hearing itself in time: ranks after every settled page (D87)
    this.marks = new Map();    // nonce -> heard(): own marks waiting for their echo (D80)
    this.barrier = null;       // {at, epoch, p}: the last mark sent (shared by the deadlines that come due with it)
    this.echoes = false;       // an own message came back at least once (a stub network without echo keeps the old verdicts)
    this.probing = new Set();  // siblings being probed for silence
  }

  #say(t, extra = {}) {
    if ( this.stopped && t !== "bye" ) return;
    this.emit({ ms: "page", t, user: this.user, id: this.id, born: this.born, ...(this.stale ? { stale: true } : {}),
      ...(this.ready ? {} : { joining: true }), ...(this.settling ? { settling: true } : {}), ...extra });
  }
  #log(kind, extra = {}) { this.trace?.push({ page: this.id, kind: `page.${kind}`, ...extra }); }

  /** Start: hello, the settle window, the watch loop. */
  start() {
    if ( this.helloAt !== null ) return;
    this.helloAt = this.now();
    this.#say("hello", this.prevId ? { prev: this.prevId } : {});
    this.setTimer(() => { this.settleDone = true; this.#readyUp(); }, this.settleMs);
    this.#arm();
  }

  /** Foundry's "ready" (page.mjs): the world is loaded, the page answers in time from now on. */
  markLoaded() {
    if ( this.loaded ) return;
    this.loaded = true;
    this.#readyUp();
  }

  /** D82: settle window over and loaded: say so (siblings count this page from now on), then decide. */
  #readyUp() {
    if ( this.ready || this.stopped || !this.settleDone || !this.loaded ) return;
    this.ready = true;
    // D87: settle first when there is a sibling to rank against (siblings answered the hello in the settle window; a page
    // that comes later is younger). A network without echo (a module's stub) ends it after one pingMs: 0.2.3's rule
    if ( this.quiet && this.peers.size ) { this.settling = true; this.#settle(); }
    this.#log("ready", this.settling ? { settling: true } : {});
    this.#say("hello");
    for ( const w of this.waiters.splice(0) ) w();
    this.resolve();
  }

  /** D87: probe the page's own link with a mark (the path a sibling's ping and this page's pong take: the server and back,
   *  then this page's task queue) until it comes back within lagMs, every time, for ms in a row (the timer between two probes
   *  late by lagMs or more counts as a miss too); then say so (hello without
   *  `settling`) and decide again (a sibling acting meanwhile hands the role over now, D83). A timer probe is not enough:
   *  on lane 20 a page starved its socket messages for 4 s while no single task lasted 2 s. */
  #settle() {
    const q = { ...QUIET, ...this.quiet }, t0 = this.now();
    let quietFrom = t0, cap = null;
    const done = (why) => {
      if ( !this.settling ) return;
      this.settling = false;
      if ( cap ) this.clearTimer(cap);
      this.#log("settled", { ms: this.now() - t0, why });
      if ( this.stopped ) return;
      this.#say("hello");
      if ( why !== "acting" ) this.#changed("settled");   // from #set: the decision under way reports the change
    };
    this.endSettle = done;
    cap = this.setTimer(() => done("cap"), q.capMs);
    const probe = () => {
      if ( this.stopped ) { if ( cap ) this.clearTimer(cap); return; }
      if ( !this.settling ) return;
      const nonce = `${this.id}:q${++this.nonce}`, sent = this.now();
      // no echo within pingMs: a network without echo (0.2.3's rule from now), or the mark was lost (a socket cut) or this page
      // was too busy to hear it: not quiet, probe again
      const mute = this.setTimer(() => {
        if ( !this.marks.has(nonce) ) return;
        this.marks.delete(nonce);
        if ( !this.echoes ) return done("no echo");
        quietFrom = this.now();
        this.#log("busy", { lag: quietFrom - sent, echo: "none" });
        probe();
      }, this.pingMs);
      this.marks.set(nonce, (ok) => {
        this.marks.delete(nonce);
        this.clearTimer(mute);
        if ( !ok || this.stopped || !this.settling ) return;   // stop() ends every mark with false
        const now = this.now();
        if ( now - sent >= q.lagMs ) { quietFrom = now; this.#log("busy", { lag: now - sent, echo: "late" }); }
        if ( now - quietFrom >= q.ms ) return done("quiet");
        const due = now + q.tickMs;
        this.setTimer(() => {
          // the pause between two probes counts too: a block that starts after an echo and ends before the next mark is sent
          if ( this.now() - due >= q.lagMs ) { quietFrom = this.now(); this.#log("busy", { lag: quietFrom - due, timer: true }); }
          probe();
        }, q.tickMs);
      });
      this.#say("mark", { to: this.id, nonce });
    };
    probe();
  }

  #arm() {
    if ( this.watchMs > 0 && !this.stopped ) this.watch = this.setTimer(() => this.#tick(), this.watchMs);
  }

  #tick() {
    if ( this.stopped ) return;
    const now = this.now();
    this.#say("hello", { again: true });
    // D91 (0.2.6): a settled sibling this page has heard nothing from for pingMs is probed on every tick, by the acting page too
    // (until 0.2.5 only after three watch periods: a crashed NON-acting page stayed listed for 15-24 s, while a crashed acting
    // page goes in ~WATCH_MS + deadMs because its siblings ping it every tick). Every page says hello every watchMs and any
    // message refreshes `seen`, so a live sibling is mostly skipped. A sibling that says it is still loading or settling (busy
    // by its own word, D82/D87) keeps the old three periods. Never dropped on the silence alone: a thawed page's own clock ran
    // while it heard nothing (D80); the ping verdict waits for its echo and for deadMs (D86, slow is not dead)
    const leadPinged = this.decided && !this.current ? this.#lead().id : null;   // resolve() below pings it anyway
    for ( const [id, p] of this.peers ) {
      if ( id === leadPinged ) continue;
      const busy = p.ready === false || p.settling;
      if ( now - p.seen > (busy ? 3 * this.watchMs : this.pingMs) ) this.#probe(id, "silent");
    }
    for ( const [id, d] of this.dropped ) if ( now - d.at > 6 * this.watchMs ) this.dropped.delete(id);
    if ( this.decided ) this.resolve();   // a non-acting page pings the acting one: a dead leader is found without a caller
    this.#arm();
  }

  /** A socket reconnect (F14 [W]: messages sent while cut off are lost): verdicts made while cut off are worthless. */
  reconnected() {
    if ( this.stopped ) return;
    this.dropped.clear();
    if ( this.helloAt === null ) return this.start();
    this.connects++;
    if ( !this.stale ) {
      // D19: what it missed while cut off is not resent: rejoin as a stale page (a fresh sibling acts from now on)
      this.stale = true;
      this.born = Math.max(this.now(), this.born + 1);
      this.#log("stale", { born: this.born });
      this.#say("hello");
      this.#changed("stale");
      return;
    }
    this.#say("hello");
  }

  /** Back from the browser's page cache: it said bye on pagehide, so it rejoins as the youngest page. */
  shown() {
    if ( !this.stopped ) return this.reconnected();
    this.stopped = false;
    this.dropped.clear();
    this.born = Math.max(this.now(), this.born + 1);
    this.#say("hello");
    this.#arm();
    this.#changed("shown");
  }

  /** pagehide: tell the siblings, stop answering. */
  bye() {
    if ( this.stopped ) return;
    this.#say("bye");
    this.stop();
  }

  stop() {
    this.stopped = true;
    if ( this.watch ) this.clearTimer(this.watch);
    for ( const done of [...this.pings.values()] ) done(false);
    for ( const heard of [...this.marks.values()] ) heard(false);
    for ( const w of this.waiters.splice(0) ) w();
  }

  /** A protocol message; `senderId` is the user id the server stamped on it (F3). */
  receive(msg, senderId, { local = false } = {}) {
    if ( this.stopped || !msg || typeof msg !== "object" || msg.ms !== "page" || typeof msg.t !== "string" ) return;
    if ( senderId !== this.user || msg.user !== this.user || typeof msg.id !== "string" ) return;
    if ( msg.id === this.id ) {   // the own echo (F3): proof that this page's link works and its earlier input is handled
      this.echoes = true;
      if ( msg.t === "mark" ) this.marks.get(msg.nonce)?.(true);
      return;
    }
    { // D86: any message of a known sibling (also one addressed to another sibling) proves it alive now
      const q = this.peers.get(msg.id);
      if ( q && Number(msg.born) === q.born ) q.seen = this.now();
    }
    if ( msg.to !== undefined && msg.to !== this.id ) return;   // addressed to a sibling
    if ( msg.t === "bye" ) {
      // the fast bye (BroadcastChannel, `local`) overtakes what the page sent on the socket before it: confirm() waits for
      // the socket bye too, so a sibling's last "run"/"ran" (rpc, D17) has arrived before this page takes its work over
      if ( local && this.peers.has(msg.id) ) this.byeWait.set(msg.id, this.now());
      else if ( !local ) this.byeWait.delete(msg.id);
      if ( this.peers.delete(msg.id) ) {
        // a ping to it in flight (an acting check, a confirm) ends now: waiting out pingMs would keep this page from acting
        for ( const [nonce, to] of this.pingTo ) if ( to === msg.id ) this.pings.get(nonce)?.(false);
        this.#changed("bye", { from: msg.id });
      }
      return;
    }
    if ( msg.t === "gone" ) {
      // D81: a gone is that sibling's answer to this page's ping (it answers a page it declared dead with a gone, never a
      // pong), also to a ping sent under an older load time (socket.io's send buffer after a cut): the sibling is alive. Left
      // to time out, the ping would drop it, and the gone sent back would make the sibling that rightly took over rejoin
      for ( const [nonce, to] of [...this.pingTo] ) if ( to === msg.id ) this.pings.get(nonce)?.(true);
      if ( Number(msg.of) === this.born ) this.#reborn(msg.id);   // verdicts on an older load time are spent
      return;
    }
    const born = Number(msg.born);
    if ( !Number.isFinite(born) ) return;
    const d = this.dropped.get(msg.id);
    if ( d && d.born === born ) {   // a page declared dead speaks again with the same load time: it must rejoin as a new page
      this.#say("gone", { to: msg.id, of: born });
      return;
    }
    if ( d ) this.dropped.delete(msg.id);
    const p = this.peers.get(msg.id);
    const stale = msg.stale === true, ready = msg.joining !== true, settling = ready && msg.settling === true;
    this.peers.set(msg.id, { born, seen: this.now(), stale, ready, settling });
    if ( !p || p.born !== born || p.stale !== stale || p.ready !== ready || p.settling !== settling ) {
      this.#changed("peer", { from: msg.id, born, ...(ready ? {} : { joining: true }), ...(settling ? { settling: true } : {}) });
    }
    if ( msg.t === "hello" ) {
      this.#say("here", { to: msg.id });
      if ( typeof msg.prev === "string" && msg.prev !== this.id && this.peers.has(msg.prev) ) this.#probe(msg.prev);
    } else if ( msg.t === "ping" ) this.#say("pong", { to: msg.id, nonce: msg.nonce });
    else if ( msg.t === "pong" ) this.pings.get(msg.nonce)?.(true);
  }

  /** A sibling declared this page dead (it was frozen or cut off): rejoin as the youngest page. */
  #reborn(by) {
    this.born = Math.max(this.now(), this.born + 1);
    this.#log("reborn", { by, born: this.born });
    this.#say("hello");
    this.#changed("reborn");
  }

  #probe(id, why = "prev") {
    if ( this.probing.has(id) ) return;
    this.probing.add(id);
    const born = this.peers.get(id)?.born;
    this.ping(id).then((alive) => {
      this.probing.delete(id);
      if ( alive === false && this.peers.get(id)?.born === born ) this.#drop(id, born, why);
    });
  }

  #drop(id, born, why) {
    this.peers.delete(id);
    this.dropped.set(id, { born, at: this.now() });
    this.#log("drop", { peer: id, why });
    this.#say("gone", { to: id, of: born });
    this.#changed("drop", { peer: id });
  }

  #changed(why, extra = {}) {
    this.ver++;
    this.dirty = true;
    this.#log("change", { why, ...extra });
    // D83: a page that learns of a better candidate stops acting NOW, before the round trip that checks it: the candidate
    // waits for this page's answer before it acts (handover), so the two never act at once
    if ( this.decided && this.current && this.#lead().id !== this.id ) this.#set(false);
    if ( this.decided ) this.resolve();
  }

  /** Resolves once this page's siblings have had time to answer its hello and the page is loaded (D82). */
  settled() {
    return new Promise((resolve) => { if ( this.ready || this.stopped ) resolve(); else this.waiters.push(resolve); });
  }

  /** The candidates for the lead: this page, every ready sibling, and a joining sibling only while this page does not act
   *  (an acting page keeps acting until the joining page is ready; a page that does not act waits for an older one, D82). */
  #lead() {
    const cands = [{ id: this.id, born: this.born, stale: this.stale, settling: this.settling }];
    for ( const [id, p] of this.peers ) if ( p.ready !== false || !this.current ) {
      // D87: a joining page will settle after its ready too, so it is in the same class as a settling page (by age within it,
      // D82: a page that does not act waits for an older joining one). Without D87 here (quiet off) the 0.2.3 order stays
      cands.push({ id, born: p.born, stale: p.stale, settling: p.settling || (!!this.quiet && p.ready === false) });
    }
    return leaderOf(cands);
  }

  /** D80: has every message the server sent to this page before NOW been handled? A mark to itself and back (FIFO per link).
   *  false: no echo within pingMs (this page cannot hear itself). Without any echo so far (a stub network): true. */
  heard() {
    if ( !this.echoes ) return Promise.resolve(true);
    const now = this.now();
    if ( this.barrier && this.barrier.at >= now && this.barrier.epoch === this.connects ) return this.barrier.p;
    const nonce = `${this.id}:m${++this.nonce}`;
    const p = new Promise((resolve) => {
      const heard = (ok) => { if ( !this.marks.has(nonce) ) return; this.marks.delete(nonce); this.clearTimer(timer); resolve(ok); };
      const timer = this.setTimer(() => heard(false), this.pingMs);
      this.marks.set(nonce, heard);
      this.#say("mark", { to: this.id, nonce });
    });
    this.barrier = { at: now, epoch: this.connects, p };
    return p;
  }

  /** Is the sibling page alive? true: it answered (pong, or gone: D81); false: dead (no answer within pingMs, this page
   *  heard its own mark sent after the deadline: D80, no answer for deadMs and nothing at all for pingMs: D86), or it said
   *  bye; null: unknown (this page cannot hear itself, or its socket reconnected since the ping: no verdict).
   *  The ping is sent twice, at 0 and pingMs/2, so one lost message is not a death sentence; until deadMs have passed (a page
   *  busy with a long task cannot answer, D86) it is sent again, round after round. */
  ping(to) {
    if ( this.stopped ) return Promise.resolve(false);
    const nonce = `${this.id}:${++this.nonce}`;
    return new Promise((resolve) => {
      const done = (alive) => {
        if ( !this.pings.has(nonce) ) return;
        this.pings.delete(nonce); this.pingTo.delete(nonce); this.clearTimer(timer); this.clearTimer(again); resolve(alive);
      };
      const epoch = this.connects, t0 = this.now();
      let timer, again;
      const round = () => {
        timer = this.setTimer(() => {
          if ( !this.pings.has(nonce) ) return;
          // sent before a reconnect: it may have left only now, with the mark, from socket.io's send buffer: no verdict
          if ( epoch !== this.connects ) return done(null);
          this.heard().then((heard) => {
            if ( !this.pings.has(nonce) ) return;
            if ( !heard || epoch !== this.connects ) return done(null);
            // everything the sibling sent before now is handled (D80). D86: no answer for deadMs since the first ping, and
            // nothing at all from it for the last pingMs = dead; before that it may be busy (a long task): ask again
            const p = this.peers.get(to), now = this.now();
            if ( p && !this.stopped && (now - t0 < this.deadMs || now - p.seen < this.pingMs) ) { this.#say("ping", { to, nonce }); return round(); }
            done(false);
          });
        }, this.pingMs);
        again = this.setTimer(() => { if ( this.pings.has(nonce) ) this.#say("ping", { to, nonce }); }, this.pingMs / 2);
      };
      round();
      this.pings.set(nonce, done);
      this.pingTo.set(nonce, to);
      this.#say("ping", { to, nonce });
    });
  }

  /** Decide now (coalesced): true on exactly one live page of this user. */
  resolve() {
    if ( !this.resolving ) this.resolving = this.#decide().finally(() => { this.resolving = null; });
    return this.resolving;
  }

  async #decide() {
    for ( ;; ) {
      if ( this.stopped ) return this.#set(false);
      if ( !this.ready ) return false;   // a joining page never leads (D82); settled() waits for ready
      const ver = this.ver;
      const lead = this.#lead();
      let acting;
      if ( lead.id === this.id ) {
        if ( !this.current ) {
          // D83 handover: each ready sibling (one may be acting) answers a ping sent after this page's last message, so it has
          // heard that this page leads (and stopped acting, #changed) before this page starts
          const others = [...this.peers].filter(([, p]) => p.ready !== false).map(([id, p]) => ({ id, born: p.born }));
          const alive = await Promise.all(others.map((p) => this.ping(p.id)));
          others.forEach((p, i) => { if ( alive[i] === false && this.peers.get(p.id)?.born === p.born ) this.#drop(p.id, p.born, "handover"); });
          if ( ver !== this.ver ) continue;
          if ( this.stopped ) return this.#set(false);
          if ( alive.some((a) => a === null) ) return this.#set(false);   // cannot hear itself: not now (the next tick retries)
        }
        acting = true;
      } else {
        // an older page, ready or still loading (then this page waits for it, but a page that died while loading is found
        // here like any other: a loading page busy past PING_MS is dropped and rejoins on its next message)
        const alive = await this.ping(lead.id);
        if ( alive === false ) {
          if ( this.peers.get(lead.id)?.born === lead.born ) this.#drop(lead.id, lead.born, "ping");
          continue;
        }
        acting = false;   // alive, or unknown (this page cannot hear itself: in doubt, do nothing)
      }
      if ( ver !== this.ver ) continue;   // the page set changed while we waited: decide again
      return this.#set(acting);
    }
  }

  #set(acting) {
    // D87: a page that acts (no settled sibling outranks it: the oldest page at start, a takeover after a crash) has no role
    // to wait for: it stops settling, so a sibling that settles sooner never takes the role from it
    if ( acting && this.settling ) this.endSettle?.("acting");
    const changed = !this.decided || acting !== this.current;
    this.current = acting;
    this.decided = true;
    if ( changed ) this.#log("acting", { acting });
    if ( changed || this.dirty ) {
      this.dirty = false;
      try { this.onChange({ acting, peers: this.list() }); } catch ( e ) { console.warn("moinen-sync | page onChange", e); }
    }
    return acting;
  }

  /**
   * Is this page STILL the acting page, checked with a round trip to every sibling right now (not the last decision)?
   * For work that must not run twice (rpc requests a sibling may take over: stage 1b D17). A page that was frozen or cut off
   * learns here that a sibling declared it gone: the sibling answers the ping with "gone" (never a pong), which reaches this
   * page before anything else from that sibling (one link, FIFO), so the page is reborn as the youngest and answers false.
   * A sibling that answers nothing within pingMs is dropped (the same verdict as everywhere else). A success stays good for
   * CONFIRM_MS of this page's clock while the page set is unchanged: a freeze moves the clock on, so it never outlives one.
   */
  async confirm() {
    if ( this.stopped ) return false;
    await this.settled();
    // a sibling that said bye on the BroadcastChannel: wait (at most pingMs) for its socket bye, which comes after its last
    // socket messages (one link, FIFO)
    for ( const [id, at] of this.byeWait ) if ( this.now() - at > this.pingMs ) this.byeWait.delete(id);
    while ( this.byeWait.size && !this.stopped ) {
      await new Promise((r) => this.setTimer(r, 25));
      for ( const [id, at] of this.byeWait ) if ( this.now() - at > this.pingMs ) this.byeWait.delete(id);
    }
    // one task first: events queued before this one (a thawed tab runs its backlog one task at a time: a new sibling's hello,
    // the broadcast of its write) are handled before the check reads the page set (property seed 717)
    await new Promise((r) => this.setTimer(r, 0));
    if ( this.stopped ) return false;
    const now = this.now();
    if ( this.confirmed && this.confirmed.ver === this.ver && now - this.confirmed.at < CONFIRM_MS && this.current ) return !this.stopped;
    if ( !this.confirming ) {
      this.confirming = (async () => {
        const ver = this.ver, t0 = this.now(), epoch = this.connects;
        const peers = this.list();
        // D84: also this page's own mark and back, with or without siblings: its link works (a cut it has not noticed,
        // e.g. after a long freeze, answers false), and everything the server sent to it before now has been handled
        const [alive, heard] = await Promise.all([Promise.all(peers.map((p) => this.ping(p.id))), this.heard()]);
        peers.forEach((p, i) => { if ( alive[i] === false && this.peers.get(p.id)?.born === p.born ) this.#drop(p.id, p.born, "confirm"); });
        const acting = await this.resolve();
        // a slow round trip means this page may have been frozen after its ping went out: the pong was sent before a
        // sibling's verdict that this page is gone may have followed (seed 324 of the property test): ask again
        const quick = this.now() - t0 < this.pingMs / 2;
        const ok = acting && heard && epoch === this.connects && !this.stopped && alive.every((a) => a === true) && ver === this.ver && quick;
        if ( ok ) this.confirmed = { ver: this.ver, at: this.now() };
        return ok;
      })().finally(() => { this.confirming = null; });
    }
    return this.confirming;
  }

  /** True on exactly one live page of this user (waits for the settle window). */
  async acting() {
    await this.settled();
    return this.resolve();
  }

  /** The last decision without waiting; false until the first decision (in doubt, do nothing: catchUp makes up for it). */
  actingNow() { return this.decided && this.current && !this.stopped; }

  /** Known sibling pages [{id, born, stale?, joining?, settling?}]. */
  list() {
    return [...this.peers].map(([id, p]) => ({ id, born: p.born, ...(p.stale ? { stale: true } : {}), ...(p.ready === false ? { joining: true } : {}),
      ...(p.settling ? { settling: true } : {}) }));
  }
}
