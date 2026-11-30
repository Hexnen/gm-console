import { relayFetch } from "./relay-fetch.mjs";
import { MODULE_ID } from "./boards.mjs";
import { executeMacro, saveLayout, unpackFire } from "./execute.mjs";
import { invalidate, slices } from "./state-slices.mjs";
import { buildState } from "./state-board.mjs";
import { postResult } from "./commands.mjs";

let stream = null;
let retryTimer = null;
let retryDelay = 2000;
let pushTimer = null;
let lastPayload = "";
/**
 * The tail of every state push, so exactly one is ever in flight.
 *
 * Three independent things publish — the 250 ms debounce, the chat feed's own
 * 1.2 s window, and the forced pushes after a save, a star, a stream opening or a
 * resync — and nothing used to stop two of them overlapping. The relay keeps one
 * snapshot and replaces it, so the one that *finished* last was the one the
 * tablets got, while `lastPayload` was set by the one that *resolved* last: two
 * different orders, and when they disagreed the console recorded a state the relay
 * was not holding. Every later unchanged push then matched that fingerprint and
 * returned early, so the tablet stayed frozen on the losing snapshot until
 * something happened to change the state again.
 */
let pushChain = Promise.resolve();
/**
 * How long one state push may take, body read included. Every push waits for the
 * one before it, so a request that never settles (a half-open socket, a relay host
 * that went to sleep) would otherwise freeze every later tablet update until the
 * browser gave up on it. An abort is a failed push like any other: the fingerprint
 * is forgotten and the next push resends.
 */
const STATE_PUSH_TIMEOUT_MS = 15000;
/**
 * Sequence number carried by every push, so the relay can tell "older" from
 * "newer" rather than "arrived later". Never reset while the tab lives.
 */
let pushSeq = 0;
/**
 * Which publishing session these sequence numbers belong to.
 *
 * The relay ignores a body whose `seq` is not greater than the last it accepted
 * for the same `gen`, and accepts anything under a `gen` it has not seen — which
 * is what makes a reloaded GM tab, whose counter starts again at 1, publishable at
 * all. So this must be a fresh value whenever the counter goes backwards, i.e.
 * whenever the module starts up or reconnects from scratch, and must *not* change
 * between two ordinary pushes.
 *
 * It is also declared on the event stream — `?role=gm&gen=…`, see connect() — which
 * is minted here and in reconnect(), both strictly before the EventSource is built,
 * so the value on the stream and the value in the body are always the same one. The
 * relay uses that to make the tab it *delivers* fires to and the tab it *accepts*
 * pushes from the same tab (relay/server.mjs, boundGen/electPublisher). Without it
 * the two elections are independent, and a GM with a popped-out second window can
 * end up firing macros from one tab while publishing from the other.
 */
let pushGen = newPushGen();
/** Set once the relay has rejected our credential, so the retry loop stops and the GM is warned exactly once. */
let authRejected = false;
/** The permanent "rejected" toast shown by abandon(), removed when the latch is cleared (a later success must not leave it on screen). */
let abandonNote = null;
/**
 * Monotonic connection generation, bumped by every teardown and every connect.
 * An async continuation captures the value it started under and gives up when it
 * no longer matches: without that, `disconnect()` cannot cancel an in-flight
 * `verifyThenRetry()`, and when that resumes it opens a second EventSource on top
 * of the live one — two streams, so one tap on the tablet runs the macro twice.
 */
let epoch = 0;
/**
 * Set when the relay closed this tab's stream on purpose because a newer GM tab
 * took its place (the relay caps GM streams per token). A parked tab does not
 * retry: with more tabs than the cap, retrying made each evicted tab come back as
 * the newest and evict the next, round and round. It comes back by reconnect()
 * (a settings change) or when the GM returns to this tab.
 */
let parked = false;
/* -------------------------------------------- */
/*  Relay transport                             */
/* -------------------------------------------- */

/**
 * Read connection config, returning null when the link is not usable.
 * @returns {{base: string, token: string}|null}
 */
export function config() {
  if ( !game.settings.get(MODULE_ID, "enabled") ) return null;
  const base = game.settings.get(MODULE_ID, "relayUrl").trim().replace(/\/+$/, "");
  const token = game.settings.get(MODULE_ID, "token").trim();
  // No token means "not paired yet", not "a credential worth trying". Connecting
  // with an empty one earns a 401 the moment the GM types the relay URL, which
  // latches authRejected and leaves a permanent red "your token was rejected"
  // toast on screen before any token has ever existed — and blocks reconnecting
  // once one does. The pairing window reads the settings itself precisely so it
  // still works while this returns null.
  if ( !base || !token ) return null;
  return { base, token };
}

/**
 * Why the link is not up, or "" when it is up or deliberately off.
 *
 * Three settings and all three are `scope: "client"`, which is the right scope —
 * a relay address and a device token belong to the browser sitting in front of the
 * GM, not to the world — but it means a *new browser or profile is a new setup*,
 * with the same world, the same boards and the same paired tablets behind it. That
 * state used to be completely silent: `config()` returned null because there is no
 * URL, and "needs pairing" was false for exactly the same reason, so nothing
 * connected, nothing was published and nothing said so. Meanwhile the relay still
 * holds the last snapshot some other browser pushed, so the tablet goes on drawing
 * a live-looking console of a session nobody is publishing to.
 * @returns {""|"unconfigured"|"unpaired"}
 */
function linkState() {
  // Off on purpose is not a problem to report. The GM unticked it.
  if ( !game.settings.get(MODULE_ID, "enabled") ) return "";
  if ( !game.settings.get(MODULE_ID, "relayUrl").trim() ) return "unconfigured";
  if ( !game.settings.get(MODULE_ID, "token").trim() ) return "unpaired";
  return "";
}

/**
 * The last state announceLink() spoke about, so it speaks once per state and not
 * once per call. `null` rather than "" so the first call always announces,
 * including the first call in a session that is already fine — which announces
 * nothing, and latches that.
 * @type {string|null}
 */
let announcedLink = null;

/**
 * Say once, on the GM's own screen, that this browser is not publishing.
 *
 * Called from reconnect(), which is every settings change plus `ready` — so the
 * notice appears when the tab opens unconfigured, appears again if the GM clears
 * the URL later, and does not repeat while nothing has changed. The alternative
 * shapes were both wrong: a notice per reconnect nags on every keystroke-driven
 * onChange, and a notice only on `ready` misses the GM who empties the field.
 */
function announceLink() {
  const state = linkState();
  if ( state === announcedLink ) return;
  announcedLink = state;
  if ( state === "unpaired" ) ui.notifications.info(game.i18n.localize("GMCONSOLE.Notify.NoToken"));
  else if ( state === "unconfigured" ) ui.notifications.warn(game.i18n.localize("GMCONSOLE.Notify.Unconfigured"));
}

/**
 * Rebuild the named slices and publish, once, 250 ms from now.
 *
 * The invalidation happens immediately and the push is debounced, which is the
 * only order that works: one Playlist#playAll raises several document hooks, and
 * a slice invalidated after the push had already been coalesced away would sit
 * stale until something unrelated moved.
 * @param {...string} names  Slices that may have changed. None means "all of them",
 *                           which is what a caller with no idea should say.
 */
function schedulePush(...names) {
  if ( names.length ) invalidate(...names);
  else slices.clear();
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => pushState(), 250);
}

/**
 * Coalescing window for chat, in milliseconds.
 *
 * Chat gets a scheduler of its own because it is the only slice whose source can
 * fire twenty times inside one combat round, and because of what a push costs: the
 * relay keeps one snapshot and replaces it (relay/server.mjs, the POST /api/state
 * handler), so a message worth a hundred and fifty bytes re-sends the board, the
 * library, the scenes and the encounter with it. Nothing in this module can make
 * that frame smaller — only rarer.
 *
 * 1.2 s is chosen against how the feed is read rather than against the wire: it is
 * a second screen someone glances at, so a roll landing "within about a second" is
 * indistinguishable from instant, while an area-of-effect macro posting a dozen
 * messages must cost one frame and not a dozen. The ordinary 250 ms debounce would
 * still be five frames for that burst.
 */
const FEED_PUSH_MS = 1200;
let feedTimer = null;
/**
 * When the last chat-driven push went out, so a lull is not made to wait. On the
 * monotonic clock — see monotonicNow.
 *
 * Starts at minus infinity, i.e. "never", which is the only value that means what
 * a zero used to. A zero was "long enough ago" only because it was being compared
 * against the wall clock, where it stands for 1970; against a clock whose origin is
 * the moment this tab opened it stands for *now*, and the first message of the
 * session would have been held back by the whole window for no reason.
 */
let feedPushedAt = -Infinity;

/**
 * A clock that only ever moves forwards.
 *
 * `Date.now()` does not: it is the wall clock, and an NTP correction, a VM resume
 * or a GM fixing their system time steps it in either direction. A backward step
 * makes the difference below come out larger than any real interval, so the feed's
 * window computed a wait of up to that whole step — and `if ( feedTimer ) return`
 * meant every message arriving during it rode a frame that was minutes away. The
 * chat feed simply stopped. `performance.now()` is monotonic by specification and
 * is what this kind of interval wants; the fallback is for a Node harness old
 * enough not to expose it, where the wall clock is all there is anyway.
 * @returns {number}  Milliseconds since some fixed, unspecified point.
 */
function monotonicNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

/**
 * Publish the chat feed, at most once per FEED_PUSH_MS.
 *
 * Leading edge after a quiet spell, trailing edge during a burst: the first message
 * after nothing goes out immediately (the wait computes to zero), and everything
 * that arrives while the window is open rides one frame at the end of it. So a busy
 * round costs a bounded number of frames per second no matter how loud it gets,
 * which is the property that matters — the alternative is a console whose bandwidth
 * is decided by how many dice the players pick up.
 *
 * The invalidation happens now and the push happens later, which is the only order
 * that works — see schedulePush. Nothing else is invalidated: the board, the
 * library, the scenes and the encounter are cached slices and are re-serialised but
 * never rebuilt, and none of them can have changed because a message was posted.
 */
function scheduleFeedPush() {
  invalidate("feed");
  // A frame is already booked; this message rides it rather than booking a second.
  if ( feedTimer ) return;
  feedTimer = setTimeout(() => {
    feedTimer = null;
    feedPushedAt = monotonicNow();
    pushState();
  }, Math.max(0, FEED_PUSH_MS - (monotonicNow() - feedPushedAt)));
}

/**
 * A fresh publishing-session id.
 *
 * Time plus randomness rather than a counter: a counter would restart at the same
 * value every time the tab reloads, which is precisely the case `gen` exists to
 * tell apart. randomID is Foundry's own, with a fallback because this is evaluated
 * while the module is still loading.
 * @returns {string}
 */
function newPushGen() {
  const random = globalThis.foundry?.utils?.randomID?.() ?? Math.random().toString(36).slice(2, 12);
  return `${Date.now().toString(36)}-${random}`;
}

/**
 * Did the relay say it stored this push?
 *
 * A whitelist, not a blacklist, and that is the whole design. This used to name
 * the refusals it knew — `accepted: false`, `superseded: true`, the word
 * "superseded" in the body — and read everything else as success, so the relay
 * could only ever be *added to* in one direction: a refusal it learned to express
 * some new way ("a different GM owns this session") arrived here as an answer
 * matching none of the known refusals, and the console recorded the push as
 * stored. It then never sent that state again, and the tablet held a console that
 * had been rejected. Refusing something the relay actually accepted costs one
 * redundant push; accepting something it refused costs the session.
 *
 * So only these are acceptance:
 *  - `accepted: true`, the contract (relay/server.mjs answers this on 200), or
 *  - a 2xx with no `accepted` field at all *and* nothing that looks like a
 *    refusal, which is the relay that predates the contract and answers a bare
 *    `{ok: true}` or an empty body. That tolerance is deliberate — the module and
 *    the relay are versioned separately and a GM will run one of each across an
 *    upgrade — but it is the only tolerance, and any newer relay says `accepted`.
 *
 * Everything else, including a shape nobody here has seen, is a refusal.
 * @param {number} status   HTTP status.
 * @param {string} answer   The response body, as text.
 * @returns {boolean}
 */
function pushAccepted(status, answer) {
  // 409 is the natural status for "a newer state already won", whatever the body
  // says; anything outside 2xx was never a stored state either.
  if ( (status < 200) || (status > 299) ) return false;

  const text = String(answer ?? "").trim();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    // A pre-contract relay's non-JSON answer. Exactly two forms are known to have
    // meant success, and an unrecognised sentence is not read as one of them.
    return !text || /^ok$/i.test(text);
  }

  // The contract. Present but not literally `true` — false, "no", a reason string,
  // an object describing who won — is a refusal, and so is a body that is not a
  // plain object: a bare scalar carries no verdict, and an array of them says
  // nothing about which one this push got.
  if ( !body || (typeof body !== "object") || Array.isArray(body) ) return false;
  if ( "accepted" in body ) return body.accepted === true;

  // No `accepted`: a relay older than the contract. Take `ok: true` (or an answer
  // with no verdict in it) and refuse anything carrying a refusal-shaped field,
  // whatever its vocabulary — this is the branch a newer relay never reaches.
  if ( ("superseded" in body) || ("error" in body) || ("refused" in body) ) return false;
  if ( "status" in body ) return body.status === "ok";
  return body.ok !== false;
}

/**
 * Why the relay would not store a push, in its own words.
 *
 * Two reasons mean two different things and only one of them is a problem:
 * `superseded` says a newer snapshot of *ours* got there first, which is the queue
 * working; `not-publisher` says another GM tab holds the publishing post
 * (relay/server.mjs, electPublisher) and will hold it for as long as its stream is
 * open, so nothing this tab sends can land until the post changes hands. Read for
 * the log only — the verdict is pushAccepted's, and an answer this cannot parse is
 * still a refusal there.
 * @param {string} answer
 * @returns {{reason: string, publisher: string}}
 */
function pushRefusal(answer) {
  let body;
  try {
    body = JSON.parse(String(answer ?? ""));
  } catch {
    body = null;
  }
  return {
    reason: (typeof body?.error === "string") ? body.error.slice(0, 40) : "unknown",
    publisher: (typeof body?.publisher === "string") ? body.publisher.slice(0, 40) : ""
  };
}

/**
 * The refusal this tab has already reported, so a second window does not write a
 * line per push for as long as it is open. Reset the moment a push is accepted.
 * @type {string}
 */
let lastRefusal = "";

/**
 * Publish the console to the relay, one push at a time.
 *
 * The queue is the point. Pushes are raised by three independent schedulers and
 * the relay stores whichever body it finishes reading last, so overlapping them
 * put the console's idea of what the tablets hold out of step with what they
 * actually held — see `pushChain`. Serialising also makes `seq` mean what it says:
 * the bodies leave in the order they were built.
 *
 * The state is built when this push's turn comes rather than when it was asked
 * for, so a push that waited publishes the world as it is now and not as it was
 * when something queued it.
 * @param {boolean} [force]  Send even when nothing changed.
 * @returns {Promise<void>}  Settles when *this* push has been answered.
 */
export async function pushState(force = false) {
  const run = pushChain.then(() => sendState(force), () => sendState(force));
  // The chain must not be a promise anybody can reject: one failed push would
  // otherwise reject every push queued behind it, which is the opposite of what a
  // retry queue is for.
  pushChain = run.then(() => {}, () => {});
  return run;
}

/**
 * One push. Only ever called from the queue in pushState.
 * @param {boolean} force
 * @returns {Promise<void>}
 */
async function sendState(force) {
  const cfg = config();
  if ( !cfg ) return;
  // A forced push is one of four rare things — the stream came up, the relay asked
  // for a resync, a layout was saved, a star was toggled — and every one of them
  // means "I am not sure what the tablet has". Rebuild the lot: the cost is one
  // walk of the boards and macros at moments that already involve a round trip,
  // and the alternative is every future caller of pushState(true) having to
  // remember which slice it invalidated.
  if ( force ) slices.clear();
  // A throw here (an unreadable board flag, a system whose combatant getters
  // throw) used to reject this promise, and
  // every caller fires pushState without awaiting it (the debounce timer, the
  // stream's open and sync handlers), so it surfaced only as an unhandled
  // rejection. Say what failed and leave the fingerprint alone.
  let state;
  try {
    state = buildState();
  } catch ( err ) {
    console.error(`${MODULE_ID} | could not build the console state`, err);
    return;
  }
  // updatedAt always differs, so compare everything else. Computed before `seq` and
  // `gen` go on: those change on every push by design and would make every
  // fingerprint unique, which is the comparison this exists to make possible.
  const fingerprint = JSON.stringify({ ...state, updatedAt: 0 });
  if ( !force && (fingerprint === lastPayload) ) return;
  const body = JSON.stringify({ ...state, seq: ++pushSeq, gen: pushGen });

  try {
    const signal = AbortSignal.timeout(STATE_PUSH_TIMEOUT_MS);
    const res = await relayFetch(cfg, "/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal
    });
    // 409 is an answer, not a transport failure: it says a newer state won.
    if ( !res.ok && (res.status !== 409) ) throw new Error(`relay said ${res.status}`);
    const answer = await res.text().catch(() => "");
    // A body read cut off by the timeout reads as "" here, which a pre-contract
    // relay used to send for success; this push was never answered, so fail it.
    if ( signal.aborted ) throw new Error("state push timed out");
    if ( !pushAccepted(res.status, answer) ) {
      // The relay is holding something other than this. Forget the fingerprint so
      // the next push actually goes out instead of matching a state that was
      // never stored — the exact wedge this whole mechanism exists to prevent.
      lastPayload = "";
      // Said once per refusal, not once per push. `not-publisher` lasts as long as
      // the other tab's stream does, so a line per push would be a console full of
      // one fact. There is no retry here and deliberately so: the next attempt is
      // whatever changes the world next, and the handover itself always arrives as
      // a `sync` — the relay asks every GM for a snapshot whenever a GM stream
      // opens or closes, which is the only moment the post can move.
      const { reason, publisher } = pushRefusal(answer);
      const mark = `${reason}/${publisher}`;
      if ( mark !== lastRefusal ) {
        lastRefusal = mark;
        console.warn(`${MODULE_ID} | the relay refused a state push (seq ${pushSeq}, ${reason})`
          + (publisher ? ` — session "${publisher}" is publishing` : ""));
      }
      return;
    }
    lastRefusal = "";
    // Recorded only now, and only for a push the relay confirmed. Assigning it
    // before the request meant a 401 poisoned the fingerprint: the relay never got
    // this state, yet every later identical push matched and returned early, so the
    // tablet's board froze for good with nothing in the log to say why.
    lastPayload = fingerprint;
  } catch ( err ) {
    console.warn(`${MODULE_ID} | failed to push state`, err);
    lastPayload = "";
  }
}

/** Close and forget the live stream. The only place `stream` is ever cleared. */
function closeStream() {
  if ( !stream ) return;
  stream.close();
  stream = null;
}

export function disconnect() {
  // Bump first: any async continuation already past its own await is now stale
  // and will abort instead of resurrecting the connection behind our back.
  epoch++;
  clearTimeout(retryTimer);
  retryTimer = null;
  closeStream();
}

export function reconnect() {
  if ( !game.user?.isGM ) return;
  disconnect();
  parked = false;
  retryDelay = 2000;
  lastPayload = "";
  // A new publishing session. The relay may be a different process than the one
  // that saw the last `seq` — the usual reason to reconnect deliberately is that
  // the GM pointed the module at another relay or rotated the token — and under a
  // `gen` it has never seen it accepts whatever arrives, so the first push after
  // this always lands. The counter itself is left alone: it only has to rise.
  pushGen = newPushGen();
  // A deliberate reconnect means the GM changed something (usually the token in
  // the pairing window), so give a previously rejected credential a fresh start.
  authRejected = false;
  clearAbandonNote();
  announceLink();
  connect();
}

function connect() {
  const cfg = config();
  if ( !cfg ) return;
  if ( authRejected ) return;

  // Never assign over a live stream: two EventSources both receive every 'fire'
  // and one tap runs the macro twice. Callers are expected to have disconnected
  // already; this makes that not matter.
  closeStream();
  const generation = ++epoch;

  // `gen` names this publishing session on the stream itself. Additive — a relay
  // that does not read it is unaffected — and it is what lets the relay pin the
  // publishing post to the same stream it picks for `fire`, rather than electing
  // the two independently. Safe to read here: pushGen is minted at load and again
  // in reconnect(), both before this line, and never between two pushes.
  const es = new EventSource(`${cfg.base}/api/events?role=gm&token=${encodeURIComponent(cfg.token)}`
    + `&gen=${encodeURIComponent(pushGen)}`);
  stream = es;
  /** The relay said it is closing this stream for a newer GM tab. */
  let evicted = false;

  // Another tab of this profile may have switched the console off or pointed it
  // at another relay. Its storage event normally reconnects this tab first; this
  // covers a request that arrives before that, so a stream opened with settings
  // that no longer hold never runs anything it could not report back.
  const outdated = () => {
    const now = config();
    if ( now && (now.base === cfg.base) && (now.token === cfg.token) ) return false;
    reconnect();
    return true;
  };

  es.addEventListener("open", () => {
    retryDelay = 2000;
    // A stream that actually opened proves this credential is good. Clear the
    // latch: during a token rotation the relay drops the old GM streams *before*
    // it answers the rotate, so a 401 for the dead token can still be in flight
    // while this healthy one comes up, and latching it would kill the link until
    // a reload. The epoch check in verifyThenRetry is the primary guard; this is
    // the one that also covers a latch set from any other direction.
    authRejected = false;
    clearAbandonNote();
    console.log(`${MODULE_ID} | connected to ${cfg.base}`);
    pushState(true);
  });

  es.addEventListener("fire", event => {
    if ( outdated() ) return;
    const data = parse(event);
    if ( !data ) return;
    const reqId = String(data.reqId);
    // executeMacro answers every refusal and every macro failure itself, but the
    // reads before its own try (the active board, the params) can still throw on a
    // corrupted flag or a system mid-migration. Uncaught, that is an unhandled
    // rejection here and a tablet left waiting out the relay's five-minute TTL.
    Promise.resolve()
      .then(() => executeMacro(reqId, unpackFire(data)))
      .catch(err => {
        console.error(`${MODULE_ID} | a fire request could not be handled`, err);
        postResult(reqId, { ok: false, text: String(err?.message ?? err) });
      });
  });

  // Latency probe: answer immediately, run nothing.
  es.addEventListener("probe", event => {
    if ( outdated() ) return;
    const data = parse(event);
    if ( data ) postResult(String(data.reqId), { ok: true, probe: true });
  });

  es.addEventListener("layout", event => {
    if ( outdated() ) return;
    const data = parse(event);
    // Report instead of swallowing: a rejected layout means the tablet's save
    // silently did nothing, and the GM is the only one who can see why.
    const reqId = String(data?.reqId ?? "");
    saveLayout(reqId, data?.groups, data?.board).catch(err => {
      console.error(`${MODULE_ID} | rejected a layout from the relay`, err);
      ui.notifications.warn(game.i18n.localize("GMCONSOLE.Notify.LayoutRejected"));
      // The tablet is holding the only copy of this edit and has to be told the
      // save did not happen, or it will drop it as saved when its ack times out.
      if ( reqId ) postResult(reqId, { ok: false, text: "Układ odrzucony przez konsolę" });
    });
  });

  es.addEventListener("sync", () => pushState(true));

  es.addEventListener("devices", event => {
    const data = parse(event);
    if ( data ) Hooks.callAll("gmConsoleDevices", data.devices ?? []);
  });

  // Sent by a relay that is about to close this stream because a newer GM tab
  // connected over the cap. An older relay never sends it and keeps the old
  // retrying behaviour.
  es.addEventListener("evicted", () => { evicted = true; });

  es.addEventListener("error", () => {
    // A stream that has already been superseded must not restart anything.
    if ( stream !== es ) return;
    closeStream();
    clearTimeout(retryTimer);
    if ( evicted ) {
      parked = true;
      console.log(`${MODULE_ID} | a newer GM tab took over the relay link; this tab reconnects when you return to it`);
      return;
    }
    verifyThenRetry(generation);
  });
}

/**
 * An SSE error event carries no status, so a rotated token and a flaky network
 * look identical and the loop would retry forever in silence. Probe /api/ping —
 * the same thing the tablet page does — and give up loudly when the credential
 * is the problem, since no amount of retrying will fix that.
 * @param {number} generation  The connection epoch this check belongs to.
 */
async function verifyThenRetry(generation) {
  const cfg = config();
  if ( !cfg ) return;
  try {
    const res = await relayFetch(cfg, "/api/ping", { cache: "no-store" });
    // Everything below acts on a snapshot of the world taken before the await.
    // If the credential changed meanwhile — the usual case, because rotation
    // kills this stream and only then hands over the new token — this answer is
    // about the *old* one and both the retry and the abandon would be wrong.
    if ( generation !== epoch ) return;
    // 401: the relay does not know this token at all — reset, or rotated elsewhere.
    if ( res.status === 401 ) return abandon("GMCONSOLE.Notify.TokenRejected");
    if ( res.ok ) {
      // A device token pings fine but is refused the gm role, so the stream can
      // never open. Same dead end, different cause.
      const { level } = await res.json().catch(() => ({}));
      if ( generation !== epoch ) return;
      if ( level && (level !== "master") ) return abandon("GMCONSOLE.Notify.NotMaster");
    }
  } catch {
    // Relay unreachable — a transient outage. Keep retrying, keep quiet.
  }
  if ( generation !== epoch ) return;
  retryTimer = setTimeout(connect, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30000);
}

/**
 * Stop reconnecting and tell the GM once. Cleared by reconnect().
 * @param {string} messageKey  Localization key explaining what went wrong.
 */
function abandon(messageKey) {
  if ( authRejected ) return;
  authRejected = true;
  clearTimeout(retryTimer);
  retryTimer = null;
  const message = game.i18n.localize(messageKey);
  console.warn(`${MODULE_ID} | ${message}`);
  abandonNote = ui.notifications.error(message, { permanent: true });
}

/** Take down the permanent toast abandon() put up, once the latch it reported is cleared. */
function clearAbandonNote() {
  try { abandonNote?.remove?.(); } catch { /* already gone */ }
  abandonNote = null;
}

function parse(event) {
  try {
    return JSON.parse(event.data);
  } catch {
    return null;
  }
}

export { parked, scheduleFeedPush, schedulePush };
