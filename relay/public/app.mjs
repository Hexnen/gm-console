import { haptics } from "/haptics.mjs";

const $ = sel => document.querySelector(sel);
const grid = $("#grid"), empty = $("#empty"), dot = $("#dot"),
      statusText = $("#statusText"), toast = $("#toast"), lagEl = $("#lag"),
      toastMsg = $("#toastMsg"), toastUndo = $("#toastUndo"),
      queuedEl = $("#queued"), editBtn = $("#editBtn"), saveBtn = $("#saveBtn"),
      picker = $("#picker"), pickList = $("#pickList"), pickSearch = $("#pickSearch"),
      pickTitle = $("#pickTitle"), findBtn = $("#findBtn"),
      wakeEl = $("#wake"), installBtn = $("#installBtn"),
      // Not `prompt`: that would shadow window.prompt for the whole module.
      promptSheet = $("#prompt"), promptTitle = $("#promptTitle"), promptFields = $("#promptFields"),
      paramsSheet = $("#params"), paramsTitle = $("#paramsTitle"), paramsList = $("#paramsList"),
      // Not `leave`: that reads as a verb everywhere it would be used below.
      leaveSheet = $("#leave"), leaveWhat = $("#leaveWhat"),
      // Not `queue`: that name is the array of parked taps everywhere below.
      queueSheet = $("#queue"), queueList = $("#queueList"),
      panel = $("#panel"), panelList = $("#panelList"), panelBtn = $("#panelBtn"),
      panelReadonly = $("#panelReadonly"),
      // Not `combat`: that name is the encounter itself everywhere below.
      combatSheet = $("#combat"), combatList = $("#combatList"), combatBtn = $("#combatBtn"),
      combatTitle = $("#combatTitle"), combatReadonly = $("#combatReadonly"),
      // Not `feed`: that name is the array of messages everywhere below.
      feedSheet = $("#feed"), feedList = $("#feedList"), feedBtn = $("#feedBtn"),
      feedNew = $("#feedNew"), feedReveal = $("#feedReveal");

const KEY = "gm-console-device";
const HOLD_MS = 650;
// The relay drops a pending call after PENDING_TTL_MS without telling anyone, so
// nothing can arrive after that — but that bound is moving from 30 s to 5 minutes
// precisely because a macro may sit on a Dialog waiting for a human. Two marks,
// then: past the short one the call is merely late and the tile says so; only
// past the long one is it certainly dead. Never leave a tile pulsing amber on a
// promise nobody kept, and never call a Dialog a failure at 32 s.
const CALL_SLOW_MS = 32000;
const CALL_TIMEOUT_MS = (5 * 60 * 1000) + 5000;
/*
 * How long a tile holds the colour of its verdict.
 *
 * The green flash is the only confirmation that the macro actually ran, and it is
 * read from arm's length in a dim room over a table somebody is talking across —
 * the GM taps, looks up, then looks back. At 340 ms it was reliably over before
 * the glance came back, which left "it ran" and "the tap never registered" looking
 * identical. Just under a second is long enough to catch on the way back and short
 * enough that a run of taps does not turn the board into a light show.
 *
 * The red is left at a full second, where it has always been: it was never the
 * unreadable one, and failure is the state that should sit a beat longer than
 * success. "Still running" has no duration here at all — .waiting is a class held
 * for as long as the call is out and cleared by settle() when the answer lands,
 * so there is nothing to lengthen.
 */
const FLASH_OK_MS = 900;
const FLASH_BAD_MS = 1000;
/** One nominal tile edge; fitTiles() picks the nearest size that fills a row. */
const TILE_PX = 116;

/*
 * Recently fired macros — on this device, in localStorage, and deliberately not
 * in a flag on the GM's user.
 *
 * Three reasons, in order of weight. It has to be there when nothing else is: the
 * offline queue exists precisely because the GM's tab goes away, and a recents
 * list that needed a round trip would be empty exactly when the console is
 * degraded and repeating the last thing matters most. It costs nothing per tap:
 * a GM-side list would mean a user-flag write on *every single fire*, which
 * raises updateUser, which pushes the whole state to every paired device — a
 * write and a full re-serialisation for a convenience. And it is genuinely a
 * property of this device's session; the laptop the GM prepares on and the tablet
 * at the table are used for different things, and a synced list would have each
 * one constantly rewriting the other's.
 *
 * The trade-off accepted: a freshly paired tablet starts with nothing. That is
 * the right shape — recents are a session artefact, favourites are the thing that
 * is supposed to follow the GM, and those live on the GM's user (see toggleFav).
 */
const RECENT_KEY = "gm-console-recent";
const RECENT_MAX = 12;

/**
 * Console commands. Not macro ids — see COMMAND_PREFIX in scripts/gm-console.mjs
 * for why they ride the fire channel and why a leading "!" can never collide with
 * a real Foundry id.
 *
 * The convention is `"!" + name + PARAM_SEP + JSON.stringify(payload)`, answered
 * on the ordinary result channel with the same `{ok, macro, text}` a macro run
 * reports. sendCommand() below is the only thing that builds one.
 */
const COMMAND_PREFIX = "!";
const CMD_FAV = "fav";        // {id, on}      star a macro
const CMD_SCENE = "scene";    // {id}          activate a scene
const CMD_PLAY = "play";      // {id, sound?}  start a playlist, or one track
const CMD_STOP = "stop";      // {id?}         stop one playlist, or everything
const CMD_FADE = "fade";      // {id, ms}      set the playlist's stored fade
const CMD_VOL = "vol";        // {ch, v} | {id, v}   channel volume, or a playlist's
const CMD_SOUNDS = "sounds";  // {id}          list a playlist's tracks (answers only)
/* Combat. `id` is always the encounter and `who` always a combatant inside it —
 * the same shape as {id, sound} on a playlist — and the GM refuses either the
 * moment it stops being the one it published. */
const CMD_TURN = "turn";      // {id, d}            step one turn forward (1) or back (-1)
const CMD_ENDCOMBAT = "endcombat"; // {id}          delete the encounter
const CMD_HP = "hp";          // {id, who, d}       apply a signed change to what the row shows
const CMD_COND = "cond";      // {id, who, status, on}  put a condition on, or take it off
const CMD_CONDS = "conds";    // {id, who}          list the conditions this world offers (answers only)
/* Chat. The broadcast carries the public feed; this asks for the same list with the
 * whispers and blind rolls filled in, and the answer reaches this tablet alone. */
const CMD_FEED = "feed";      // {}                 the recent chat, secrets included (answers only)
/* The broadcast carries a hidden combatant as a stub ({id, hidden, active?}) because a
 * viewer may be lying in front of the players; this asks for the encounter with those
 * rows filled in, and the answer reaches this tablet alone. */
const CMD_COMBAT = "combat";  // {}                 the encounter, hidden combatants included (answers only)

/*
 * Tile parameters. Every bound here is a copy of the one in scripts/boards.mjs,
 * which cannot be imported: that file lives in the Foundry module and this page is
 * served by the relay. The duplication is deliberate and one-directional — these
 * only keep the editor honest while it is being typed into, so a drift makes the
 * tablet stricter or laxer about what it *offers*, never about what runs. The GM's
 * console re-sanitises every declaration and re-validates every value against its
 * own stored board before a macro sees anything.
 */
const MAX_PARAMS = 8;
const MAX_CHOICES = 20;
const MAX_PARAM_KEY = 32;
const MAX_PARAM_TEXT = 200;
const PARAM_TYPES = [["number", "liczba"], ["text", "tekst"], ["choice", "wybór"]];
const PARAM_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/* Names Foundry itself puts into a macro's scope, plus the reserved words — see
 * the long note on RESERVED_PARAM_KEYS in scripts/boards.mjs, which is where this
 * is actually enforced. Kept short here on purpose: it exists to paint the field
 * red while the GM types, not to be the gate. */
const PARAM_RESERVED = new Set([
  "speaker", "actor", "token", "character", "scope", "arguments", "await", "break",
  "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "eval", "export", "extends", "false", "finally", "for",
  "function", "if", "implements", "import", "in", "instanceof", "interface", "let",
  "new", "null", "package", "private", "protected", "public", "return", "static",
  "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void",
  "while", "with", "yield"
]);
/**
 * Separates the macro id from the values packed behind it.
 *
 * The relay rebuilds a fire frame from exactly `reqId`, `macroId` and `device`
 * (relay/server.mjs, the POST /api/fire handler) and drops every other field the
 * tablet posted, so a sibling `args` never reaches the GM today. `macroId` it
 * forwards verbatim, so the values ride there instead. `args`/`tile` are *also*
 * sent as their own fields: the GM reads those first, so the day the relay
 * forwards them this packing goes away from both ends without a flag day. A
 * Foundry id is 16 characters of [A-Za-z0-9], so the separator cannot occur
 * inside a real one.
 */
const PARAM_SEP = "?";
const GAP_PX = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--s2")) || 8;

let token = localStorage.getItem(KEY) ?? "";
// `combat` is null until a GM snapshot says otherwise, and goes back to null the
// moment one says there is no encounter: its presence is the whole signal that a
// fight is on, so it must never be remembered from a previous frame.
// `feed` starts null rather than []: an absent key means "this GM's console does not
// send a feed", which is a console the button must not appear on, while an empty
// array means "nobody has said anything yet", which is a sheet worth opening.
let state = { groups: [], library: [], favorites: [], scenes: [], audio: { playlists: [], volume: {} }, combat: null, feed: null };
/**
 * What this tablet was paired as, per the relay: "console", "viewer", or "master"
 * for a browser holding the GM's own token. Advisory only — the relay refuses a
 * viewer's /api/fire outright (ROLE_CAPS in relay/server.mjs grants it "connect"
 * and nothing else), so this exists so the panel can say so up front instead of
 * letting the GM discover it by tapping something and getting a 403.
 */
let deviceRole = "console";
let gmOnline = false, source = null, unloading = false, suspended = false;
let retryTimer = null, retryDelay = 1500;
let editing = false, dirty = false;
/**
 * The board as it stood when this edit session opened — the thing "Odrzuć" puts
 * back.
 *
 * A deep copy, because the editor works in place: a size button writes `item.size`,
 * the lock writes `item.confirm`, the group name writes `group.name`, and the
 * parameter editor rewrites `item.params` on the very objects `state.groups` holds.
 * Anything shallower would "restore" a board into its own edits.
 *
 * Rebased, never re-taken on the way out: an accepted save makes the saved
 * arrangement the new baseline (see takeSave), and a snapshot the GM sent while the
 * edit was clean is the board being edited from that moment on. Deliberately *not*
 * cleared when edit mode closes — a save refused for board identity puts the page
 * straight back into edit mode holding the same work, and that is the same edit
 * session, against the same baseline.
 * @type {object[]|null}
 */
let editSnapshot = null;
/**
 * Which board the GM is currently serving, as they last published it:
 * `{key, label, rev}`, or null from a console that predates the field.
 *
 * Kept outside `state` on purpose. The board on screen and the board the GM is on
 * are two different facts, and they come apart exactly when it matters: while an
 * edit is dirty the snapshot is deliberately ignored, so `state` still holds the
 * arrangement being edited long after the GM has walked the party into the next
 * scene. This one is updated from *every* frame, ignored or not, because "which
 * board is live" is never part of the work in progress.
 */
let activeBoard = null;
/**
 * The identity the current edit was started against, `{key, label, rev}`.
 *
 * Captured when edit mode opens and refreshed by each accepted save, then sent
 * with the layout so the GM can write it to the board it was made for or refuse.
 * Deliberately *not* cleared on leaving edit mode: the verdict on the save that
 * leaving triggers arrives afterwards and rebases this, and a refusal that
 * arrives then hands the same edit — still made against the same board — back.
 * Null only until the first edit, and on a console that publishes no identity.
 */
let editBoard = null;
let pickTarget = null;                 // group id awaiting a macro choice
/** Which job the picker sheet is doing: "add" a tile, or "find" and fire. */
let pickMode = "add";
/** Newest first, `{id, name}`. Loaded once at boot; see RECENT_KEY. */
let recent = readRecent();
const inflight = new Map();            // reqId -> {tile, at, probe, timer}
const queue = [];                      // taps taken while the GM was away
// Declared up here with the rest of the boot state, not down in the wake-lock
// section: the unpaired path calls showAuth() -> setStatus() -> wantWakeLock()
// while this module is still evaluating, and a `let` further down would still be
// in its temporal dead zone at that point.
/** Whether the platform offers the API at all. False over http and on old iOS. */
const wakeSupported = "wakeLock" in navigator;
/**
 * Whether the stream is up, as setStatus last saw it, and the three lines that say
 * so from inside a sheet — see paintOffline, which is the only reader of either.
 *
 * Up here for exactly the reason wakeSupported is: showAuth() -> setStatus() runs
 * during this module's own evaluation, and a `let`/`const` declared down beside
 * paintOffline would still be in its temporal dead zone when that call reads it.
 */
let streamLive = false;
const offlineNotes = [$("#panelOffline"), $("#combatOffline"), $("#feedOffline"), $("#queueOffline")];
/**
 * The controls those lines are about: what goes dim while the GM's tab is away.
 *
 * The two control lists and the feed's reveal button, and deliberately nothing
 * else. Everything on them is sent with sendCommand, which refuses while the GM is
 * offline instead of parking anything — so every control under this is one that
 * will say no. The queue's own list is the exception that proves the rule and is
 * absent on purpose: dropping a parked tap is local work needing no GM at all, and
 * that sheet is the one opened *because* the GM is away.
 *
 * The lists rather than the sheets: repaint() replaces their children, so a class
 * set here survives every rebuild, and the heading, the offline line and the close
 * button are left alone. See paintOffline.
 *
 * Up here with the notes for the temporal-dead-zone reason they are.
 */
const commandSurfaces = [panelList, combatList, feedReveal];
/**
 * What the toast's button will do, or null while it is offering nothing.
 *
 * Up here for the same reason, and it is not hypothetical: showAuth() disarms the
 * offer, showAuth() runs during this module's evaluation on an unpaired boot, and
 * armUndo() assigning to a `let` declared down beside showToast() threw before
 * setStatus() was ever reached — so a first run showed a pairing form stuck on
 * "łączenie…".
 */
let toastUndoAction = null;
let wakeLock = null;                   // WakeLockSentinel, while one is actually held
let wakeWanted = false;                // whether the console wants the screen pinned

/* ---------- boot ---------- */

const pairFromUrl = new URL(location.href).searchParams.get("pair");
if ( pairFromUrl ) {
  history.replaceState(null, "", location.pathname);
  claim(pairFromUrl);
} else if ( token ) {
  connect();
} else {
  showAuth();
}

/* ---------- pairing ---------- */

function showAuth(message = "") {
  $("#auth").hidden = false;
  grid.hidden = true;
  empty.hidden = true;
  editBtn.hidden = true;
  saveBtn.hidden = true;
  findBtn.hidden = true;
  panelBtn.hidden = true;
  combatBtn.hidden = true;
  feedBtn.hidden = true;
  // Hiding the grid is not enough. Every sheet is a modal tier *above* it, on its
  // own z-index, so a device revoked mid-session kept its feed, its scene list and
  // its encounter open over the pairing form — the whisper text included, with the
  // reveal control still live. This form means "this device may no longer see GM
  // content", and that has to reach all of it.
  closeSheets();
  // And the offer to undo the last destructive tap: it closes over a board this
  // device may no longer speak for, and a revoked tablet must not be one tap from
  // putting a group back into a state nothing will ever accept.
  armUndo(null);
  toast.classList.remove("show");
  $("#authErr").textContent = message;
  // There is no connection behind this form, so the header must not keep the
  // green dot and "MG online" it was showing when the device was still paired.
  gmOnline = false;
  setStatus(false, "niesparowany");
}

/**
 * Take every sheet off the screen.
 *
 * Each is closed through its own close function, never by setting `hidden` here,
 * because closing is where each sheet drops what it was holding — the picker its
 * hold, the panel its expanded playlist, the feed its revealed whispers. A close
 * that only hid them would leave exactly the state this exists to get rid of.
 *
 * Every branch is guarded on the sheet actually being open, which is also what
 * makes this safe to call from showAuth() during the module's own evaluation: the
 * unpaired boot path runs it before the `let`s these functions assign to have been
 * initialised, and at that point nothing is open, so nothing is touched.
 */
function closeSheets() {
  // Nothing to drop: the question holds no state of its own, and the edit it is
  // about stays exactly where it was. A revoked device simply stops being asked.
  if ( !leaveSheet.hidden ) closeLeave();
  // The parked taps themselves are left alone: a revoked device must not show what
  // it may no longer act on, but the queue is this device's own record of what the
  // GM asked for, and a re-pair is exactly when it becomes sendable again.
  if ( !queueSheet.hidden ) closeQueue();
  if ( !promptSheet.hidden ) closePrompt();
  if ( !paramsSheet.hidden ) {
    // The editor has no close function of its own; both its exits inline this,
    // and both then repaint the board, which showAuth has no use for.
    paramsItem = null;
    paramsSheet.hidden = true;
  }
  if ( !picker.hidden ) closePicker();
  if ( !panel.hidden ) closePanel();
  if ( !combatSheet.hidden ) closeCombat();
  if ( !feedSheet.hidden ) closeFeed();
}

$("#auth").addEventListener("submit", e => {
  e.preventDefault();
  const code = $("#codeInput").value.trim().toUpperCase();
  if ( code ) claim(code);
});

async function claim(code) {
  try {
    const res = await fetch("/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, name: deviceName() })
    });
    if ( !res.ok ) {
      const msg = res.status === 429 ? "Za dużo prób. Odczekaj chwilę." : "Kod nieprawidłowy lub wygasł.";
      return showAuth(msg);
    }
    const data = await res.json();
    token = data.token;
    localStorage.setItem(KEY, token);
    $("#auth").hidden = true;
    connect();
  } catch {
    showAuth("Brak połączenia z relayem.");
  }
}

function deviceName() {
  const ua = navigator.userAgent;
  if ( /iPad/.test(ua) ) return "iPad";
  if ( /Android/.test(ua) ) return "Android";
  if ( /iPhone/.test(ua) ) return "iPhone";
  return "Tablet";
}

/* ---------- which board is live ---------- */

/**
 * Note which board the GM is serving, and deal with it having moved.
 *
 * The board changing under this page is legitimate — the GM looked at another
 * scene, and each scene has its own console — but two things this page holds are
 * about *the board they were made on* and stop meaning anything when it changes:
 * an edit in progress, and an open parameter prompt. Both used to survive the
 * change unnoticed, because the frame that carried the news was the very frame the
 * edit guard drops; the tap or the save then went up describing a tile the GM's
 * console no longer has in front of it, and was resolved against whatever tile of
 * that macro the new board happened to carry.
 *
 * So: say so, once, in the two places where it matters. The prompt is closed,
 * because its values were typed for a tile that is no longer on screen and there
 * is no honest way to re-target them. The edit is *kept* — it is the user's work,
 * and the only copy of it — and simply cannot be saved until the GM is back on the
 * board it was made for; saveLayout says that in as many words.
 * @param {{key?: string, label?: string, name?: string, rev?: string}|undefined} board
 */
function trackBoard(board) {
  const next = (typeof board?.key === "string") && board.key
    ? { key: board.key, label: String(board.label ?? board.name ?? board.key), rev: String(board.rev ?? "") }
    : null;
  // Both sides have to be known for "it moved" to mean anything: a console that
  // publishes no board at all has not moved, it has never said where it is.
  const moved = !!(activeBoard && next && (next.key !== activeBoard.key));
  activeBoard = next;
  if ( !moved ) return;

  if ( !promptSheet.hidden ) {
    closePrompt();
    haptics.trigger("error");
    showToast(`Plansza zmieniła się na „${next.label}” — parametry anulowane`, true);
  }
  // Exactly the condition the state handler ignores frames under, because that is
  // when `state.groups` is the edit rather than the GM's board.
  if ( editing && (dirty || drags.size) ) {
    showToast(`Plansza zmieniła się na „${next.label}” — zmiany w „${editBoard?.label ?? "poprzedniej"}” czekają`, true);
  }
}

/* ---------- transport ---------- */

/**
 * The device token as an `Authorization: Bearer` header (cleanup GMC-6), so it stays
 * out of URLs and therefore out of access and proxy logs. This page is served by the
 * relay itself (same origin, no preflight), so the relay that serves it reads the
 * header. The EventSource below still carries the token in its query string: SSE
 * cannot set headers.
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
function authHeaders(extra = {}) {
  return { ...extra, Authorization: `Bearer ${token}` };
}

function connect() {
  clearTimeout(retryTimer);
  source?.close();
  source = new EventSource(`/api/events?role=pad&token=${encodeURIComponent(token)}`);

  source.addEventListener("open", () => {
    retryDelay = 1500;
    setStatus(true, "połączono");
    refreshRole();
  });

  source.addEventListener("state", e => {
    let incoming;
    try {
      incoming = JSON.parse(e.data);
    } catch {
      return;                            // a truncated frame is no reason to wipe the board
    }
    if ( !isSnapshot(incoming) ) return awaitSnapshot();
    // Before the edit guard below, because this is the one thing about an incoming
    // frame that is never part of the arrangement being edited — and the one thing
    // that decides whether that arrangement can still be saved at all.
    trackBoard(incoming.board);
    // A layout edit in progress is the user's work; do not stomp it. A drag counts
    // from its first frame, not from the commit: render() would destroy the very
    // element the document pointermove handler keeps re-inserting, which leaves a
    // duplicate whose model item is gone — and the orphan then falls back to a
    // default that is neither locked nor illustrated.
    // `saves.size`, not just `editing`: leaving edit mode fires the save and turns
    // editing off in the same tap, and the verdict on that save arrives a round
    // trip later. Until it does, `state.groups` is still the only copy of the
    // edit — a refusal puts the page straight back into edit mode holding it — so
    // a frame arriving in that window must be treated exactly like one arriving
    // mid-edit rather than overwriting work that was never stored.
    // An open parameter editor counts too, before its first keystroke: it holds the
    // tile object itself, and a replaced `state` would leave it editing an orphan.
    if ( (editing || saves.size || posting) && (dirty || drags.size || paramsItem) ) {
      state.library = incoming.library ?? state.library;
      // Same reasoning as the library: neither is part of the arrangement being
      // edited, and a star made from the tile tools has to survive its own echo.
      state.favorites = incoming.favorites ?? state.favorites;
      // Neither are the scenes or the music: a GM rearranging tiles is still at a
      // table where the track can end, and the panel must not freeze behind an
      // edit it has nothing to do with.
      state.scenes = incoming.scenes ?? state.scenes;
      state.audio = incoming.audio ?? state.audio;
      // `?? null`, not `?? state.combat`: for every other slice a missing key means
      // "the GM sent nothing about this", but here it means "there is no fight",
      // and a tracker left on screen after the encounter ended is a tracker that
      // would advance the turn of something that no longer exists.
      state.combat = incoming.combat ?? null;
      // Same as the scenes and the music: the table goes on talking and rolling
      // while the GM tidies their board, and a feed frozen behind an edit would be
      // the one panel that is *only* useful live.
      state.feed = incoming.feed ?? state.feed;
      if ( !picker.hidden ) renderPickList();
      if ( !panel.hidden ) renderPanel();
      syncCombat();
      syncFeed();
      return;
    }
    state = incoming;
    // Nothing is being protected, so this frame *is* the board on screen now —
    // including in edit mode, where the tools are simply re-rendered over it. An
    // edit started from here belongs to this board, so that is what the next save
    // must name — and it is also what a later "Odrzuć" has to fall back to, since
    // the arrangement the edit session opened on is no longer on screen.
    if ( editing ) {
      editBoard = activeBoard;
      editSnapshot = snapshotGroups();
    }
    render();
    // The sheet is not rebuilt by render(), and a star is only ever confirmed by
    // the GM's next snapshot — so this is where it lights up.
    if ( !picker.hidden ) renderPickList();
    // Likewise the panel: "what is playing" is only ever the GM's answer, so every
    // ▶ and ■ on it lights up here and nowhere else. That is also what makes it
    // survive the GM reloading — the state is rebuilt from the Playlist documents,
    // so the next snapshot after the reload is simply the truth again.
    // The combat sheet needs no line of its own here: render() ends in
    // syncCombat(), which is where a turn taken on the GM's laptop lands and where
    // the encounter reappears after the GM's tab has been reloaded — whose turn it
    // is, the round and every hit point are documents in the world, so the first
    // snapshot after a reload is simply the truth again.
    if ( !panel.hidden ) renderPanel();
  });

  source.addEventListener("presence", e => {
    const wasOnline = gmOnline;
    gmOnline = JSON.parse(e.data).gm;
    setStatus(true, gmOnline ? "MG online" : "brak MG");
    // The waiting line names whose move it is, and that is exactly what a presence
    // frame changes. Guarded on the flag rather than on `#empty` being visible,
    // because the other thing that placeholder says — "this board is empty, go and
    // add something" — is about a board that did arrive and must not be overwritten.
    if ( awaitingSnapshot ) awaitSnapshot();
    if ( gmOnline && !wasOnline ) flushQueue();
    if ( gmOnline ) probe();
  });

  // The GM re-paired this tablet as a viewer, or back. The relay pushes this to
  // the affected device only (relay/server.mjs, the POST /api/devices/role
  // handler), so the panel can grey itself out without waiting for a refused tap.
  source.addEventListener("role", e => {
    try {
      setRole(JSON.parse(e.data)?.role);
    } catch {
      // A frame we cannot read says nothing about what this device may do; the
      // relay is still the one that decides, and it will refuse or allow as ever.
    }
  });

  source.addEventListener("result", e => {
    const data = JSON.parse(e.data);
    // A listing answers a question the panel asked and is not a verdict on an
    // action, so it is claimed before the in-flight bookkeeping and never becomes
    // a toast, a green tile or a buzz.
    if ( takeAnswer(data) ) return;
    // Likewise a save's verdict: it settles the edit, not a tile, and it is the
    // one result that can hand work back to the user rather than report on it.
    if ( takeSave(data) ) return;
    // And a tap that was flushed out of the queue: no tile to paint, but a
    // refusal the user has to hear about — see takeFlushed.
    if ( takeFlushed(data) ) return;
    const call = takeCall(data.reqId);
    if ( !call ) return;
    showLag(Math.round(performance.now() - call.at));
    if ( call.probe ) return;
    // The verdict is what the GM's tab reports, not what the send did, so the
    // tile's colour and the buzz have to be decided here rather than in fire().
    // A caveat attached at send time — today only "this ran without the values
    // its tile would have asked for". A run that carries one is reported in the
    // warning colour even though it succeeded, because "it worked" is exactly the
    // wrong impression to leave: it worked, but not the way the tile would have.
    const note = call.note ?? "";
    if ( data.ok ) {
      haptics.trigger("success");
      settle(call.tile, "hit", FLASH_OK_MS);
      const line = [data.text ? `${data.macro ?? ""} → ${data.text}`.trim() : "", note].filter(Boolean).join(" · ");
      if ( line ) showToast(line, !!note);
    } else {
      haptics.trigger("error");
      settle(call.tile, "err", FLASH_BAD_MS);
      showToast([`${data.macro ?? "Makro"}: ${data.text ?? "błąd"}`, note].filter(Boolean).join(" · "), true);
    }
  });

  source.addEventListener("error", () => {
    if ( unloading ) return;
    gmOnline = false;
    setStatus(false, "rozłączono");
    if ( source?.readyState === EventSource.CLOSED ) verifyThenRetry();
  });
}

/**
 * Does this look like a real GM snapshot?
 *
 * A pad that connects before any GM has published gets a stand-in. The relay used
 * to send `{groups: [], library: []}` — indistinguishable from a genuinely empty
 * console — and is moving to an explicit marker whose exact shape is not settled,
 * so anything that is not a snapshot-shaped object, and anything that flags itself
 * as pending, is treated as "nothing to show yet" rather than as a wipe.
 * @param {unknown} data
 */
function isSnapshot(data) {
  if ( !data || (typeof data !== "object") ) return false;
  if ( data.noSnapshot || data.pending || data.awaiting || data.stale ) return false;
  return Array.isArray(data.groups);
}

/**
 * Whether `#empty` is showing the "nothing has arrived yet" line rather than the
 * "this board has no tiles on it" one. They are different sentences about different
 * situations and only this one is worth repainting when presence changes.
 */
let awaitingSnapshot = false;

/** No GM snapshot exists yet — say so instead of rendering a board we never got. */
function awaitSnapshot() {
  if ( editing || state.groups?.length ) return;   // keep the user's board and their edits
  awaitingSnapshot = true;
  grid.hidden = true;
  empty.hidden = false;
  // "Waiting" is only half an answer, and on a first run it is the half that reads
  // as a broken tablet. The other half is whose move it is: nothing will ever
  // arrive until a GM opens the world, and that happens on the other machine.
  empty.textContent = gmOnline
    ? "Czekam na dane z Foundry…"
    : "Foundry nie jest podłączone. Otwórz świat na komputerze MG — plansza pojawi się sama.";
}

addEventListener("pagehide", () => {
  unloading = true;
  suspended = true;
  // The user is leaving, or the tablet is switching apps. Drop the lock rather
  // than leave a stale sentinel behind a bfcache restore; visibilitychange
  // re-takes it on the way back in.
  releaseWakeLock();
});

/**
 * Come back from a background switch.
 *
 * `pagehide` disarms the SSE error handler on the way out, because a real unload
 * must not flash the pairing form. On a tablet that same event fires every time
 * the user switches apps, so the flag has to be cleared here — otherwise the
 * error handler stays disabled for the life of the page and a dead stream or a
 * revoked device shows a green dot and "MG online" forever.
 */
async function resume() {
  unloading = false;
  if ( !suspended || !token ) return;
  suspended = false;
  if ( !(await verifyToken()) ) return;    // revoked while away — pairing form is up
  // readyState can still say OPEN over a socket the OS killed while we were
  // backgrounded, so reconnect rather than trust it; the relay replays state.
  clearTimeout(retryTimer);
  retryDelay = 1500;
  connect();
}

addEventListener("pageshow", resume);
document.addEventListener("visibilitychange", () => {
  if ( document.hidden ) suspended = true;
  else {
    resume();
    // The UA revokes a screen lock whenever the document hides and never gives
    // it back on its own, so coming back into view is the one moment it has to
    // be asked for again.
    acquireWakeLock();
  }
});

/**
 * Tell a revoked device apart from a transient outage before wiping its token.
 * @returns {Promise<boolean>} False once the token is gone and the form is shown.
 */
async function verifyToken() {
  if ( !token ) return false;
  try {
    const res = await fetch("/api/ping", { cache: "no-store", headers: authHeaders() });
    if ( res.status === 401 ) {
      localStorage.removeItem(KEY);
      token = "";
      source?.close();
      source = null;
      showAuth("To urządzenie zostało odłączone. Sparuj ponownie.");
      return false;
    }
  } catch {
    // Relay unreachable — that says nothing about the token.
  }
  return true;
}

async function verifyThenRetry() {
  clearTimeout(retryTimer);
  if ( !(await verifyToken()) ) return;
  retryTimer = setTimeout(connect, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 15000);
}

/**
 * Put the header's news where it can still be read.
 *
 * Every sheet is `inset: 0` on the modal tier, so while one is open the dot, the
 * latency and the queue badge are all behind the scrim. A GM whose wifi drops
 * mid-fight saw nothing change at all: the turn buttons stayed bright, the
 * initiative order stayed on screen, and the first news was a tap that failed —
 * which is the worst moment to find out and the moment they are least able to act.
 *
 * Two different silences, because the GM does something different about each. A
 * dead stream means this tablet is out of touch and everything on it is a picture
 * of the past. A live stream with no GM behind it means the picture is current and
 * only the controls are dead.
 *
 * And the controls themselves, not only the sentence about them. Saying "the
 * commands from this sheet will not arrive" over a panel that looks exactly as
 * usable as it did a second ago is half a sentence, and it was the half nobody
 * read: the scenes, the playlists and the turn buttons stayed fully bright while
 * every one of them was already refused. The board has been dimming itself for the
 * milder version of this all along — see setStatus — so these borrow its class
 * rather than inventing a look of their own.
 */
function paintOffline() {
  const line = !streamLive
    ? "Brak połączenia — to, co tu widzisz, jest sprzed rozłączenia"
    : (gmOnline ? "" : "MG offline — polecenia z tego arkusza nie dotrą");
  for ( const note of offlineNotes ) {
    note.textContent = line;
    note.hidden = !line;
  }
  // Keyed on the GM alone, because that is the flag sendCommand refuses on: a dead
  // stream sets it false too (see the stream's error handler), so both silences dim
  // and the line above is what separates them.
  //
  // Deliberately not `disabled`. A disabled control cannot explain itself, and this
  // is a state that ends by itself the moment the GM's tab comes back — so a tap
  // still goes through sendCommand and still gets told why, exactly as before.
  // That is also what keeps this apart from the viewer's read-only treatment: that
  // one greys each control one by one and wears the red .warn line, because it does
  // not flap with the connection and is not mended by waiting — the GM changes it
  // in Foundry. Both can be true at once, and then both are shown.
  for ( const surface of commandSurfaces ) surface.classList.toggle("stale", !gmOnline);
}

function setStatus(live, text) {
  const healthy = live && gmOnline;
  streamLive = live;
  paintOffline();
  dot.classList.toggle("live", healthy);
  grid.classList.toggle("stale", !healthy && !editing);
  statusText.textContent = text;
  // Keyed on the stream, not on `healthy`: whether the GM's tab is up flaps on
  // every reload of Foundry, and letting the tablet go dark because the GM hit
  // F5 would be worse than holding the screen through a short outage.
  wantWakeLock(live);
}

/**
 * How long the last round trip took, said only when that is worth knowing.
 *
 * The old rule was exactly backwards: it printed every healthy number and blanked
 * above 2000 ms, so a link that had gone bad looked like a link that had gone
 * quiet — and the reading disappeared at precisely the moment the GM had started
 * wondering why nothing was happening. Which way a wrong reading fails matters
 * more here than the reading itself.
 *
 * So: under FAST_MS nothing is said, because a healthy link is what #dot is for and
 * "5 ms" is a fact nobody at a table has ever needed. Between there and SLOW_MS the
 * number appears, quietly, as a fact. From SLOW_MS up it is seconds, in the failure
 * colour — at that point it is no longer a measurement, it is the answer to "why is
 * this taking so long".
 * @param {number} ms
 */
const FAST_MS = 500;
const SLOW_MS = 2000;
function showLag(ms) {
  const slow = ms >= SLOW_MS;
  lagEl.classList.toggle("slow", slow);
  if ( ms < FAST_MS ) lagEl.textContent = "";
  // A comma, because the rest of this console is Polish and 2.4 s is not.
  else if ( slow ) lagEl.textContent = `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
  else lagEl.textContent = `${ms} ms`;
}

/* ---------- firing ---------- */

function newId() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** Does this tile ask for anything before it runs? */
function hasParams(item) {
  return Array.isArray(item?.params) && (item.params.length > 0);
}

/**
 * Where a tile sits, so the GM can tell two tiles of the same macro apart — one
 * "obrażenia = 5", one "obrażenia = 8". The GM looks the position up in its own
 * board and refuses a tap whose position no longer holds that macro, so this is a
 * hint about *which* tile and never a claim about what may be run.
 * @param {object} item
 * @returns {{group: string, index: number}|null}
 */
function locate(item) {
  for ( const group of state.groups ?? [] ) {
    const index = group.items.indexOf(item);
    if ( index >= 0 ) return { group: group.id, index };
  }
  return null;
}

/**
 * Which tile, on which board — everything about a tap that has to be decided
 * while the user is still looking at what they tapped.
 *
 * A position is only meaningful relative to a board, and the board can change
 * before the request is resolved: the tap sat in the offline queue, or the prompt
 * stayed open while the GM changed scene. Read here, at the tap, rather than
 * wherever the send eventually happens.
 * @param {object} item
 * @returns {{board: string, at: object|null}}
 */
function tapOrigin(item) {
  return { board: activeBoard?.key ?? "", at: locate(item) };
}

/**
 * The body of one /api/fire request, built once at tap time.
 *
 * Built once because a queued tap has to keep the values that were typed when the
 * user tapped, not the ones the tile happens to carry whenever the GM comes back —
 * and, for the same reason, the tile and the board it was tapped on.
 * @param {object} item
 * @param {object|null} args      Values from the prompt, or null for a plain tile.
 * @param {string} [via]          "tile" for a tap on the board, "search" for a
 *                                macro fired straight out of the find sheet.
 * @param {{board: string, at: object|null}|null} [origin]  Where the tap was made,
 *                                if it was captured earlier than this call — see
 *                                tapOrigin. Read now when it was not.
 * @returns {object}
 */
function fireBody(item, args, via = "tile", origin = null) {
  // A search fire has no tile, so it has no position to point at and no board to
  // be on — sending either would be inviting the GM to resolve it against a tile
  // whose parameters this call never collected.
  const here = (via === "tile") ? (origin ?? tapOrigin(item)) : { board: "", at: null };
  const packed = {
    ...(args ? { args } : {}),
    ...(here.at ? { at: here.at } : {}),
    ...(here.board ? { board: here.board } : {}),
    ...((via !== "tile") ? { via } : {})
  };
  // A plain tile on a console that publishes no board identity sends exactly the
  // body it has always sent, down to the byte: nothing to pack, nothing to say.
  const bare = !args && (via === "tile") && !here.at && !here.board;
  return {
    macroId: bare ? item.macroId : `${item.macroId}${PARAM_SEP}${JSON.stringify(packed)}`,
    // For a relay that forwards what it is given; harmless where it does not.
    args,
    tile: here.at,
    board: here.board,
    via
  };
}

/**
 * Read the recents list off this device.
 *
 * Bounded and shape-checked on the way in, exactly as if it had come off the
 * wire: localStorage is shared with anything else served from this origin and
 * survives every version of this page there has ever been.
 * @returns {{id: string, name: string}[]}
 */
function readRecent() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    if ( !Array.isArray(parsed) ) return [];
    return parsed
      .filter(e => e && (typeof e.id === "string") && e.id)
      .slice(0, RECENT_MAX)
      .map(e => ({ id: e.id.slice(0, 64), name: String(e.name ?? "").slice(0, 80) }));
  } catch {
    return [];
  }
}

/**
 * Record a fire, newest first.
 *
 * Called for every send — including one that only reaches the queue, and one the
 * GM goes on to refuse. "What I just tried" is what the list is for; a tap that
 * failed is the one most likely to be repeated. The stored name is a fallback
 * only: the sheet resolves each id against the live library and drops what is no
 * longer there, so a renamed macro shows its new name and a deleted one vanishes.
 * @param {string} macroId
 * @param {string} [name]
 */
function rememberRecent(macroId, name) {
  if ( !macroId ) return;
  recent = [{ id: macroId, name: name ?? "" }, ...recent.filter(e => e.id !== macroId)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {
    // Private mode, or a full quota. The in-memory list still works for this
    // session, and a console that cannot remember is not a console that is broken.
  }
}

/**
 * Park a tap for the next flush instead of losing it while the GM is away.
 * @param {object} body  A ready fire body, values and all.
 */
function enqueue(body) {
  queue.push(body);
  updateQueueBadge();
  showToast("MG offline — dodane do kolejki", true);
}

/**
 * Register an in-flight call and arm its two timers. Without the dead-man timer a
 * GM tab that closes mid-flight leaves the tile pulsing amber and the entry
 * leaking; without the softer one, a macro that stops on a Dialog turns red at
 * 32 s even though the relay will still deliver its answer minutes later.
 * @param {string} reqId
 * @param {HTMLElement|null} tile  Tile to settle; null for probes.
 * @param {boolean} [probe]        Probes expire quietly — there is nothing to report.
 * @param {string} [note]          A caveat about *this* call, shown with its result.
 *                                 It has to ride the call rather than be toasted at
 *                                 send time: on a local relay the answer comes back
 *                                 inside a hundred milliseconds and would overwrite
 *                                 it before anyone had read a word.
 */
function track(reqId, tile, probe = false, note = "") {
  // A probe round-trips without running anything, so it has no reason to outlive
  // the short bound; only real macros get the long rope.
  const timer = setTimeout(() => {
    inflight.delete(reqId);
    if ( probe ) return;
    haptics.trigger("error");
    settle(tile, "err", FLASH_BAD_MS);
    showToast("Brak odpowiedzi od MG", true);
  }, probe ? CALL_SLOW_MS : CALL_TIMEOUT_MS);

  const slow = probe ? null : setTimeout(() => {
    const call = inflight.get(reqId);
    if ( !call ) return;
    call.slow = true;
    tile?.classList.remove("busy");
    tile?.classList.add("waiting");
    showToast("Makro nadal działa — czeka na MG…");
  }, CALL_SLOW_MS);

  inflight.set(reqId, { tile, at: performance.now(), probe, timer, slow, note });
}

/**
 * Claim an in-flight call, disarming its timers so it cannot settle twice.
 * @param {string} reqId
 * @returns {object|null} The call, or null if it already settled.
 */
function takeCall(reqId) {
  const call = inflight.get(reqId);
  if ( !call ) return null;
  clearTimeout(call.timer);
  clearTimeout(call.slow);
  inflight.delete(reqId);
  return call;
}

/**
 * Send one macro.
 * @param {object} item                    The model entry behind the tile, or the
 *                                         `{macroId, name}` stand-in a search
 *                                         result fires with.
 * @param {HTMLElement|null} tile          Its element, used for feedback. Null for
 *                                         a macro fired from the find sheet with
 *                                         no tile on the board: the sheet closes
 *                                         on the tap, so there is nothing left to
 *                                         paint and the toast carries the verdict.
 * @param {object} [options]
 * @param {boolean} [options.haptic]       Suppress the send tap when the caller
 *                                         already played a cue of its own.
 * @param {object|null} [options.args]     Values collected by the prompt.
 * @param {string} [options.via]           Which surface asked; see fireBody.
 * @param {string} [options.note]          A caveat to show with the result; see track().
 * @param {object|null} [options.origin]   Which tile on which board, captured at
 *                                         the tap rather than here; see tapOrigin.
 *                                         Only the prompt needs it — everything
 *                                         else fires in the same tick as the tap.
 */
async function fire(item, tile, { haptic = true, args = null, via = "tile", note = "", origin = null } = {}) {
  const body = fireBody(item, args, via, origin);
  // Before the offline check on purpose: a tap that only made it into the queue
  // is still a thing the GM did and still the thing they are most likely to redo.
  rememberRecent(item.macroId, item.name);
  if ( !gmOnline ) return enqueue(body);
  if ( haptic ) haptics.trigger("light");
  clearTimeout(tile?._settle);
  tile?.classList.remove("hit", "err", "waiting");
  tile?.classList.add("busy");

  const reqId = newId();
  track(reqId, tile, false, note);
  try {
    const res = await fetch("/api/fire", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ reqId, ...body })
    });
    // The presence event trails the GM actually dropping, so a tap in that window
    // gets a 503 — which means what !gmOnline meant above, not a failed send.
    if ( res.status === 503 ) {
      takeCall(reqId);
      tile?.classList.remove("busy");
      // Believe the relay over the stale flag: later taps queue straight away and
      // the next presence=true edge is what flushes them.
      gmOnline = false;
      setStatus(true, "brak MG");
      return enqueue(body);
    }
    if ( !res.ok ) throw await refusal(res);
  } catch ( err ) {
    takeCall(reqId);
    haptics.trigger("error");
    settle(tile, "err", FLASH_BAD_MS);
    // The relay had already explained itself and this threw the explanation away:
    // a viewer-paired tablet got the same six words for "this device may not fire
    // anything, ever" as for a dropped wifi, and a red tile with no way to find out
    // which. See reportSendFailure.
    reportSendFailure(err, "Nie udało się wysłać");
  }
}

/**
 * The error a refused request throws, tagged as having come from the relay.
 *
 * The tag is what separates "the relay answered and said no" from "the request
 * never arrived": a fetch that rejects carries the browser talking to itself in
 * English — "Failed to fetch", "NetworkError when attempting to fetch resource" —
 * and that belongs in no toast on this page.
 * @param {Response} res
 * @returns {Promise<Error>}
 */
async function refusal(res) {
  const err = new Error((await res.text()).trim());
  err.fromRelay = true;
  return err;
}

/**
 * The one line worth reading out of a request the relay turned down.
 *
 * The role gate answers with JSON — `{"error": "…", "role": …, "need": …}` — and
 * the rest with plain text, so both shapes are unwrapped here and neither is shown
 * as itself.
 * @param {Error} err
 * @returns {string} "" when there was no refusal to read, or it explained nothing.
 */
function relayReason(err) {
  if ( !err?.fromRelay ) return "";
  const raw = (err.message ?? "").trim();
  if ( !raw ) return "";
  try {
    const parsed = JSON.parse(raw);
    if ( parsed && (typeof parsed.error === "string") ) return parsed.error;
  } catch {
    // Not JSON. The relay's plain refusals ("no gm connected", "reqId required")
    // are already the line.
  }
  return raw.slice(0, 160);
}

/**
 * Report a send the relay refused, in the words that help.
 *
 * One path for both fire() and sendCommand(), so a tile tap and a scene tap answer
 * a demotion with the same sentence. The role refusal leads whatever the caller
 * asked for: it is a fact about this device rather than something to retry, and it
 * names the one place it can be changed — which is not this tablet.
 * @param {Error} err
 * @param {string} fallback  What to say when nothing more specific came back.
 */
function reportSendFailure(err, fallback) {
  if ( refusedByRole(err) ) {
    setRole("viewer");
    return showToast("Ten tablet jest tylko do podglądu — MG zmienia to w Foundry", true);
  }
  const reason = relayReason(err);
  showToast(reason ? `${fallback}: ${reason}` : fallback, true);
}

/** Latency probe: round-trips through the GM without running anything. */
async function probe() {
  if ( !gmOnline || !token ) return;
  const reqId = newId();
  track(reqId, null, true);
  try {
    const res = await fetch("/api/probe", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ reqId })
    });
    if ( !res.ok ) takeCall(reqId);
  } catch {
    takeCall(reqId);
  }
}
setInterval(probe, 20000);

function settle(tile, cls, hold) {
  if ( !tile ) return;
  tile.classList.remove("busy", "waiting");
  tile.classList.add(cls);
  tile._settle = setTimeout(() => tile.classList.remove(cls), hold);
}

/**
 * Repaint the count, and the list behind it.
 *
 * Every mutation of `queue` goes through here — the enqueue, the flush, the two
 * removals — which is what keeps the badge and an open sheet from ever disagreeing
 * about what is parked. Guarded on the sheet being open rather than called from
 * each mutation, so a path added later cannot forget.
 */
function updateQueueBadge() {
  queuedEl.hidden = queue.length === 0;
  queuedEl.textContent = `⏳ ${queue.length}`;
  // What the pill is called out loud. Its own text is an hourglass and a number,
  // and the word that completes it is generated by ::after — which is dropped
  // entirely on a narrow screen, leaving "⏳ 3" as the whole name of a control. The
  // count has to be in here rather than in the markup's title, because the title of
  // an element that has text of its own is never read as its name.
  queuedEl.setAttribute("aria-label", `Kolejka: ${queue.length} — dotknij, żeby zobaczyć`);
  if ( !queueSheet.hidden ) renderQueue();
}

let flushing = false;

/**
 * Flushed taps whose verdict has not come back yet.
 *
 * A queued tap has never been `track()`ed — the flush reports itself as a batch,
 * and a dozen tiles that no longer exist on screen have nothing to paint amber.
 * That was fine while the only verdict a tap could get was about the macro itself.
 * It is not fine now: the commonest refusal a flush will meet is "this was tapped
 * on another board", which is precisely the tap the user has to make again, and
 * "Wysłano 3 z kolejki" would be the last thing they were told about it.
 *
 * So the ids alone are held, long enough to turn a refusal into one line. No
 * timers beyond a bound to stop the map growing, and success is still silent —
 * the batch toast already said it went.
 * @type {Set<string>}
 */
const flushed = new Set();

/**
 * Report a queued tap the GM turned down, if that is what this is.
 * @param {object} data  A `result` frame.
 * @returns {boolean}
 */
function takeFlushed(data) {
  if ( !flushed.delete(data?.reqId) ) return false;
  if ( data.ok ) return true;
  haptics.trigger("error");
  showToast(`Z kolejki: ${data.text || "odrzucone"}`, true);
  return true;
}

/**
 * Send everything parked while the GM was away.
 *
 * Refuses to run twice at once: presence flaps, and two flushes in flight
 * interleave their `queue.unshift(...kept)` — each one prepending its own
 * leftovers to a queue the other is also rewriting — which scrambles the order
 * the taps were made in and can double-send.
 */
async function flushQueue() {
  if ( flushing || !queue.length ) return;
  flushing = true;
  const pendingTaps = queue.splice(0, queue.length);
  updateQueueBadge();
  showToast(`Wysyłam ${pendingTaps.length} z kolejki…`);

  const kept = [];
  let refused = 0;
  try {
    for ( const body of pendingTaps ) {
      const reqId = newId();
      try {
        const res = await fetch("/api/fire", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ reqId, ...body })
        });
        // A 503 means the GM went away again between the presence event and this
        // request; the tap is still good, so hold it for the next flush. Any other
        // refusal is a verdict a retry cannot change — above all 401, which used
        // to be re-queued forever and re-sent on every presence edge.
        if ( res.status === 503 ) kept.push(body);
        else if ( !res.ok ) refused++;
        else {
          // Accepted by the relay; the GM's verdict is still to come. Dropped
          // after the same rope a tracked call gets, so a console that never
          // answers costs an id and not a growing map.
          flushed.add(reqId);
          setTimeout(() => flushed.delete(reqId), CALL_TIMEOUT_MS);
        }
      } catch {
        kept.push(body);               // network blip; the relay never saw it
      }
    }
    if ( kept.length ) {
      // Back at the head: these taps predate anything queued while we were sending.
      queue.unshift(...kept);
      updateQueueBadge();
    }
  } finally {
    flushing = false;
  }

  const sent = pendingTaps.length - kept.length - refused;
  const notes = [];
  if ( kept.length ) notes.push(`${kept.length} czeka dalej`);
  if ( refused ) notes.push(`${refused} odrzucono`);
  showToast(notes.length
    ? `Wysłano ${sent} z ${pendingTaps.length}; ${notes.join(", ")}`
    : `Wysłano ${sent} z kolejki`, notes.length > 0);
  // A refusal is usually a revoked device; find out rather than silently dropping.
  if ( refused ) verifyToken();
}

/* ---------- the queue, as a place ---------- */

/*
 * A parked tap is a promise this device made on the GM's behalf, and until the GM
 * comes back this page is the only thing in the world that knows about it. The
 * badge said how many; tapping it threw them all away. So the count opens a list
 * instead: what is waiting, one tap to drop any single one of them, and the
 * clear-all still there — behind a label that says what it does.
 *
 * The entries are ordinary fire bodies (see fireBody), which is what makes them
 * nameable at all: the macro id is packed into `macroId` and the values ride
 * beside it, so a row can say "Obrażenia · ile = 5" without asking anybody.
 */

function openQueue() {
  if ( !token ) return;
  queueSheet.hidden = false;
  renderQueue();
}

function closeQueue() {
  queueSheet.hidden = true;
}

/**
 * What a parked tap will run, named as well as this device can name it while the
 * GM is away.
 *
 * Three sources, best first: the tile it was tapped on, the library the GM last
 * published, and this device's own recents — which is the one that still answers
 * when the console has been reloaded and the snapshot is a stand-in. The bare id
 * is the last resort, and it is still better than "makro".
 * @param {object} body
 * @returns {string}
 */
function queuedName(body) {
  // Everything after the separator is the values, the position and the board; see
  // fireBody. What is in front of it is the id the GM will resolve.
  const id = String(body?.macroId ?? "").split(PARAM_SEP)[0];
  const onBoard = boardItemFor(id);
  if ( onBoard?.name ) return onBoard.name;
  const inLibrary = (state.library ?? []).find(m => m.id === id);
  if ( inLibrary ) return macroLabel(inLibrary);
  return recent.find(e => e.id === id)?.name || id || "makro";
}

/**
 * The values a parked tap is carrying, short enough to sit on one line.
 *
 * This is what tells two taps of the same macro apart — "obrażenia = 5" and
 * "obrażenia = 8" are the whole reason a list beats a count — so it is worth a
 * line even though it is usually empty.
 * @param {object} body
 * @returns {string}
 */
function queuedArgs(body) {
  const args = body?.args;
  if ( !args || (typeof args !== "object") ) return "";
  return Object.entries(args)
    .map(([key, value]) => `${key} = ${value}`)
    .join(", ")
    .slice(0, 120);
}

/** One parked tap: what it is, and the way to drop just this one. */
function queueRow(body, at) {
  const row = document.createElement("div");
  // `queued` is a layout variant, not a state: it keeps the name and the values it
  // is carrying together on the left instead of letting the label eat the row and
  // strand "dmg = 5" against the far edge beside the ✕. See .ctrl .row.queued.
  row.className = "row queued";

  const ordinal = document.createElement("span");
  ordinal.className = "num";
  ordinal.textContent = `${at + 1}.`;

  const label = document.createElement("span");
  label.className = "t";
  label.textContent = queuedName(body);

  row.append(ordinal, label);

  const args = queuedArgs(body);
  if ( args ) {
    const sub = document.createElement("span");
    sub.className = "sub";
    sub.textContent = args;
    row.append(sub);
  }

  const drop = document.createElement("button");
  drop.type = "button";
  drop.className = "act";
  drop.textContent = "✕";
  drop.addEventListener("click", () => {
    haptics.trigger("selection");
    // Found again rather than trusted from this closure: a flush may have emptied
    // the queue under the open sheet between the render and the tap, and splicing
    // by a stale index would drop somebody else's tap.
    const now = queue.indexOf(body);
    if ( now < 0 ) return showToast("Ten tap już wyszedł z kolejki", true);
    queue.splice(now, 1);
    updateQueueBadge();
    // The same seven-second offer every other destructive tap here makes, through
    // the same toast — see showToast. Put back where it was, because the queue is
    // ordered by when the GM made the tap.
    showToast(`Usunięto z kolejki: ${queuedName(body)}`, true, () => {
      queue.splice(Math.min(now, queue.length), 0, body);
      updateQueueBadge();
      showToast("Przywrócono do kolejki");
    });
  });
  row.append(drop);

  return row;
}

function renderQueue() {
  repaint(queueList, queue.length
    ? queue.map(queueRow)
    : [noticeRow("Kolejka jest pusta")]);
}

queuedEl.addEventListener("click", () => {
  if ( !queue.length ) return;
  haptics.trigger("selection");
  openQueue();
});

// The keyboard half of role="button". Only a real <button> gets a click synthesised
// from Enter and Space; an element that merely claims the role gets the focus ring
// and nothing else, so a tablet with a keyboard case — and anything driving this
// page by keys — could reach the pill and then not open it.
//
// Through .click() rather than openQueue(), so the guard above stays the only place
// that decides an empty queue opens nothing.
queuedEl.addEventListener("keydown", e => {
  if ( (e.key !== "Enter") && (e.key !== " ") ) return;
  // Space would otherwise scroll the board out from under the sheet it is opening,
  // and Enter is prevented with it so the two keys cannot drift apart.
  e.preventDefault();
  queuedEl.click();
});

$("#queueClose").addEventListener("click", closeQueue);
queueSheet.addEventListener("click", e => {
  // Tap-outside dismisses, exactly as the other read-and-act sheets do.
  if ( e.target === queueSheet ) closeQueue();
});

$("#queueClear").addEventListener("click", () => {
  if ( !queue.length ) return;
  // Still one tap, and still undoable for as long as the toast stands: the taps are
  // held aside rather than dropped, and the same toast that reports the clear
  // offers them back.
  const dropped = queue.splice(0, queue.length);
  updateQueueBadge();
  haptics.trigger("error");
  showToast(`Wyczyszczono kolejkę (${dropped.length})`, true, () => {
    // At the head: these taps predate anything queued since they were dropped, and
    // the queue is ordered by when the GM made the tap.
    queue.unshift(...dropped);
    updateQueueBadge();
    showToast(`Kolejka przywrócona (${dropped.length})`);
  });
});

let toastTimer;
/** How long a line stays up, and how long one that offers a way back stays up. */
const TOAST_MS = 2600;
/**
 * Longer, because this one has to be *noticed and acted on* rather than read.
 * The GM is mid-sentence: they tap, look up, finish the sentence, look back. Under
 * three seconds the offer would be gone before they knew they wanted it.
 */
const TOAST_UNDO_MS = 7000;

/**
 * Arm or disarm the way back. `toastUndoAction` is declared with the boot state;
 * see the note there for why it cannot live here.
 * @param {(() => void)|null} action
 */
function armUndo(action) {
  toastUndoAction = action ?? null;
  toastUndo.hidden = !toastUndoAction;
}

/**
 * Say one line, and — when what just happened can be taken back — offer the tap
 * that takes it back.
 * @param {string} msg
 * @param {boolean} [bad]
 * @param {(() => void)|null} [undo]  Put it back. The offer expires with the toast:
 *                                    an undo still sitting there two minutes later
 *                                    would be undoing something the GM has since
 *                                    built on top of.
 */
function showToast(msg, bad = false, undo = null) {
  toastMsg.textContent = msg;
  toast.classList.toggle("bad", bad);
  toast.classList.add("show");
  armUndo(undo);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove("show");
    armUndo(null);
  }, undo ? TOAST_UNDO_MS : TOAST_MS);
}

toastUndo.addEventListener("click", () => {
  const action = toastUndoAction;
  if ( !action ) return;
  // Disarmed before it runs, not after: an undo reports itself through showToast,
  // and a button still armed at that point would be re-shown offering to undo the
  // undo — and would then be holding a closure over state that has just moved.
  armUndo(null);
  clearTimeout(toastTimer);
  toast.classList.remove("show");
  haptics.trigger("selection");
  action();
});

/* ---------- rendering ---------- */

// The same macro may sit in two groups, so macroId cannot identify a tile: after
// a drag both would resolve to whichever item was found first and the second one
// would inherit its size and lock. Every rendered tile therefore carries its own
// key, and the map is rebuilt from scratch on each render alongside the DOM.
let tileSeq = 0;
const tileItems = new Map();           // tile key -> the model item it was built from

/**
 * Size one grid track so a whole number of them plus the fixed gaps exactly fills
 * the row. The track is used for both axes, which is what keeps tiles square; see
 * the .tiles rule for why the leftover cannot be dumped into the gaps instead.
 */
function fitTiles() {
  const w = grid.clientWidth;
  if ( !w ) return;                      // hidden, or not laid out yet
  // Nearest count rather than floor: flooring at a 360px viewport gives two 164px
  // tiles where three 107px ones sit much closer to the nominal size.
  const cols = Math.max(1, Math.round((w + GAP_PX) / (TILE_PX + GAP_PX)));
  // Round down to 1/100 px. Rounding up would overflow the row by a hair and
  // auto-fill would answer by dropping a whole column.
  const tile = Math.floor(((w - ((cols - 1) * GAP_PX)) / cols) * 100) / 100;
  grid.style.setProperty("--tile", `${tile}px`);
}
new ResizeObserver(fitTiles).observe(grid);

/**
 * Rebuild a sheet's list without throwing away what the user is in the middle of.
 *
 * A sheet rebuilds itself whenever the GM's snapshot moves, and during a fight that
 * is constantly. replaceChildren() detaches whatever the finger is in: focus falls
 * back to <body>, and on a tablet the keyboard closes half way through a number.
 * The typed value itself survives — the sheets deliberately keep it outside the DOM
 * for this reason — but a keyboard that shuts mid-number means the rest of it is
 * typed into nothing, which is worse than losing the digits already entered.
 *
 * Opt-in through `data-keep`, whose value names the control across the rebuild.
 * Most of what these lists hold is buttons, and quietly restoring focus to a button
 * that has moved would be a change nobody asked for.
 *
 * render() is deliberately not a caller: the board is rebuilt by the user's own
 * edits rather than by a frame arriving from elsewhere, and its one text field is
 * the group name, which is committed on every keystroke.
 * @param {HTMLElement} host  The container being rebuilt.
 * @param {Node[]} parts      Its new contents.
 */
function repaint(host, parts) {
  const active = document.activeElement;
  const keep = (active && host.contains(active) && active.dataset?.keep) || "";
  // A number field has no selection to read and throws when asked for one in some
  // engines, which is why this is wrapped rather than tested for by type.
  let range = null;
  if ( keep ) {
    try {
      if ( typeof active.selectionStart === "number" ) range = [active.selectionStart, active.selectionEnd];
    } catch {
      // No selection model; the caret is simply not restorable, the focus still is.
    }
  }
  host.replaceChildren(...parts);
  if ( !keep ) return;
  const again = host.querySelector(`[data-keep="${CSS.escape(keep)}"]`);
  if ( !again ) return;                  // it is genuinely not on the sheet any more
  // preventScroll: the sheet must not jump under somebody who is reading it.
  again.focus({ preventScroll: true });
  if ( range ) {
    try {
      again.setSelectionRange(range[0], range[1]);
    } catch {
      // Focus without a caret is still the field the GM was typing into.
    }
  }
}

function render() {
  // Both outlive their DOM: a hold timer would fire into a detached tile and run
  // the macro anyway, and a drag would keep re-inserting an element this pass is
  // about to throw away. Live drags are already shielded by the state handler, so
  // reaching here mid-drag means another edit control was tapped — abandoning the
  // uncommitted drag is the honest outcome, since the DOM it would read is gone.
  cancelHolds();
  abortDrags();
  // Whatever else this pass paints, it is painting a board that arrived.
  awaitingSnapshot = false;
  // An open parameter prompt is deliberately *not* closed here. It is a modal on
  // its own tier, it already holds everything it needs, and taking a half-typed
  // form away because an unrelated macro was renamed in Foundry would be worse
  // than the one thing that can go wrong: a tile deleted meanwhile, which the GM's
  // console refuses by itself the way it refuses any macro not on its board.

  if ( state.world ) $("#world").textContent = state.world;
  editBtn.hidden = false;
  // Hidden in edit mode: there the same sheet is already reachable as "+ makro"
  // with a group to put the result in, and a second entry point that fires things
  // while the board is being rearranged is a way to fire the wrong thing.
  findBtn.hidden = editing;
  // Same reason the find button hides: edit mode is for rearranging the board, and
  // a control that moves the whole table's scene while tiles are being dragged is
  // a way to do the wrong thing by reflex.
  panelBtn.hidden = editing;
  saveBtn.hidden = !editing;
  editBtn.classList.toggle("on", editing);
  document.body.classList.toggle("editing", editing);
  tileItems.clear();

  // The combat button lives and dies with the encounter, so it is painted from the
  // snapshot rather than shown once — see syncCombat.
  syncCombat();
  // Likewise the feed button, which only exists once a GM has sent a feed at all.
  syncFeed();

  const groups = state.groups ?? [];
  const anything = groups.some(g => g.items.length) || editing;
  grid.hidden = !anything;
  empty.hidden = anything;
  if ( !anything ) {
    empty.textContent = "Konsola jest pusta. Wejdź w tryb edycji i dodaj makra.";
    grid.replaceChildren();
    return;
  }

  grid.replaceChildren(...groups.map(renderGroup));
  if ( editing ) grid.append(addGroupButton());
  fitTiles();                            // the grid may have just become visible
}

function renderGroup(group) {
  const sect = document.createElement("section");
  sect.className = "sect";
  sect.dataset.groupId = group.id;

  const head = document.createElement("div");
  head.className = "sect__head";

  if ( editing ) {
    const input = document.createElement("input");
    input.value = group.name;
    input.addEventListener("input", () => { group.name = input.value; dirty = true; });
    head.append(input);
    head.append(mini("+ makro", () => openPicker(group.id)));
    head.append(mini("usuń", () => {
      // One tap took the group and every tile in it, asked nothing, and left
      // nothing to put it back — and leaving edit mode saves, so the only undo was
      // the button in the Foundry window, i.e. the laptop this console exists to
      // avoid reaching for. It still goes on the first tap, because a confirmation
      // on every delete is a tax paid mostly by people who meant it; what changes
      // is that the group is kept and the way back is offered for as long as the
      // toast is up.
      const at = state.groups.indexOf(group);
      state.groups = state.groups.filter(g => g !== group);
      dirty = true;
      render();
      const label = group.name || "grupę";
      showToast(`Usunięto „${label}” (${group.items.length})`, true, () => {
        // Clamped rather than trusted: other groups may have been added or removed
        // while the offer stood, and putting it back at the end is right where the
        // remembered index no longer exists.
        state.groups.splice(Math.min(at, state.groups.length), 0, group);
        dirty = true;
        render();
        showToast(`Przywrócono „${label}”`);
      });
    }));
  } else {
    const h = document.createElement("h2");
    h.textContent = group.name;
    head.append(h);
  }

  const tiles = document.createElement("div");
  tiles.className = "tiles";
  tiles.dataset.groupId = group.id;
  tiles.append(...group.items.map(it => tile(it, group)));

  sect.append(head, tiles);
  return sect;
}

function mini(label, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "minibtn liquid-glass";
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

function addGroupButton() {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "minibtn liquid-glass";
  b.style.alignSelf = "start";
  b.textContent = "+ nowa grupa";
  b.addEventListener("click", () => {
    state.groups.push({ id: `g${Date.now()}`, name: "Nowa grupa", items: [] });
    dirty = true;
    render();
  });
  return b;
}

/**
 * Build one macro tile.
 * @param {object} item   Entry from the GM snapshot.
 * @param {object} group  Its owning group, needed for edit operations.
 * @returns {HTMLButtonElement}
 */
function tile(item, group) {
  const b = document.createElement("button");
  b.className = "pad liquid-glass liquid-glass--hover";
  b.type = "button";
  b.dataset.size = item.size ?? "1x1";
  b.dataset.macroId = item.macroId;
  b.dataset.itemKey = `t${++tileSeq}`;
  b.dataset.confirm = item.confirm ? "1" : "0";
  // Carried on the element for the same reason `confirm` is: commitOrder's last
  // resort rebuilds an item from the DOM, and inventing "asks for nothing" for a
  // tile that does would silently turn a prompted macro into a one-tap one.
  if ( hasParams(item) ) b.dataset.params = JSON.stringify(item.params);
  tileItems.set(b.dataset.itemKey, item);
  // A hard reference as well as the keyed one: tileItems is cleared on every
  // render, so an element that outlives its pass would otherwise arrive at
  // commitOrder() with nothing behind it but its own markup.
  b._item = item;
  if ( item.missing ) b.classList.add("missing");

  if ( item.img ) {
    const img = document.createElement("img");
    img.src = item.img;
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", () => img.remove());
    b.append(img);
  }

  if ( item.confirm && !editing ) {
    const lock = document.createElement("span");
    lock.className = "pad__lock";
    lock.textContent = "🔒";
    const bar = document.createElement("span");
    bar.className = "pad__hold";
    b.append(lock, bar);
  }

  if ( hasParams(item) && !editing ) {
    const mark = document.createElement("span");
    mark.className = "pad__params";
    mark.textContent = "⚙";
    mark.title = item.params.map(p => p.label || p.key).join(", ");
    b.append(mark);
  }

  const nm = document.createElement("span");
  nm.className = "nm";
  nm.textContent = item.name;
  b.append(nm);

  if ( editing ) {
    b.append(editTools(item, group, b));
  } else if ( item.confirm ) {
    attachHold(b, () => launch(item, b, { haptic: false }));
  } else {
    b.addEventListener("click", () => launch(item, b));
  }
  return b;
}

/**
 * Take a tile from "the user meant it" to "it is on the wire".
 *
 * The lock and the prompt are two different questions and both get asked, in that
 * order: the hold means "yes, this one", the prompt means "with these values".
 * Letting the prompt stand in for the hold would quietly turn every guarded tile
 * that gained a parameter into a one-tap tile with a dialog on top — the same
 * silent downgrade commitOrder() goes out of its way to avoid — and a dialog that
 * a pocket tap can open is exactly what the lock exists to prevent. The other way
 * round is no better: nobody wants to fill in a form and only then be told to
 * hold the tile down for 650 ms.
 * @param {object} item
 * @param {HTMLElement} tileEl
 * @param {object} [options]  Passed through to fire().
 */
function launch(item, tileEl, options = {}) {
  if ( !hasParams(item) ) return fire(item, tileEl, options);
  // Read where the tap happened *now*, not when the form is submitted. A prompt is
  // a modal the user may sit in for a minute, and `item` is an object out of a
  // `state` that a snapshot can replace wholesale meanwhile — after which locate()
  // finds it nowhere and the send would carry no position at all, leaving the GM
  // to guess. Captured here, the request still describes the tile that was tapped,
  // and the GM refuses it outright if that tile is no longer what it says.
  const origin = tapOrigin(item);
  openPrompt(item, values => fire(item, tileEl, { ...options, args: values, origin }));
}

function editTools(item, group, tileEl) {
  const wrap = document.createElement("span");
  wrap.className = "pad__tools";

  const size = document.createElement("button");
  size.type = "button";
  size.textContent = item.size ?? "1x1";
  size.addEventListener("click", e => {
    e.stopPropagation();
    const order = ["1x1", "2x1", "2x2"];
    item.size = order[(order.indexOf(item.size ?? "1x1") + 1) % order.length];
    dirty = true;
    render();
  });

  const del = document.createElement("button");
  del.type = "button";
  del.textContent = "✕";
  del.addEventListener("click", e => {
    e.stopPropagation();
    // Not `group`: this closure was built when the tile was rendered, and a drag
    // into another group moves the item without re-rendering, so the captured
    // group no longer owns it and the filter would quietly match nothing.
    const owner = ownerOf(item, tileEl);
    if ( !owner ) return showToast("Nie znaleziono grupy tego kafelka", true);
    // The same offer a group delete makes, for the same reason: this is a ✕ eleven
    // pixels from the size tool on a tile the size of a thumb, and the tile it
    // deletes carries a lock, a size and a parameter declaration that took typing.
    const at = owner.items.indexOf(item);
    owner.items = owner.items.filter(i => i !== item);
    dirty = true;
    render();
    showToast(`Usunięto „${item.name}”`, true, () => {
      // Looked up again rather than trusted from this closure: the group itself may
      // have been deleted meanwhile, and re-filling a detached array would put the
      // tile somewhere nothing on screen points at.
      if ( !(state.groups ?? []).includes(owner) ) {
        return showToast(`Grupa kafelka „${item.name}” już nie istnieje`, true);
      }
      owner.items.splice(Math.min(at, owner.items.length), 0, item);
      dirty = true;
      render();
      showToast(`Przywrócono „${item.name}”`);
    });
  });

  const lock = document.createElement("button");
  lock.type = "button";
  lock.textContent = item.confirm ? "🔒" : "🔓";
  lock.classList.toggle("on", !!item.confirm);
  lock.addEventListener("click", e => {
    e.stopPropagation();
    item.confirm = !item.confirm;
    dirty = true;
    render();
  });

  // Fills the cell the lock button leaves empty — the grab handle already spans
  // both columns on its own row — so the tools grid keeps its shape and the tile
  // gains no clutter.
  const params = document.createElement("button");
  params.type = "button";
  params.textContent = hasParams(item) ? `⚙${item.params.length}` : "⚙";
  params.classList.toggle("on", hasParams(item));
  params.addEventListener("click", e => {
    e.stopPropagation();
    openParamsEditor(item);
  });

  // Not a per-tile switch like the four above: a star belongs to the macro and
  // lives on the GM's user, so the same tile in another board reads back starred.
  // It is here rather than on a normal-mode tile because the one gesture a tile
  // has to spare in normal mode is the hold, and that already means "fire the
  // guarded thing" — overloading it would be exactly the silent downgrade the
  // guard exists to prevent.
  const fav = document.createElement("button");
  fav.type = "button";
  fav.className = "fav";
  const paintFav = () => {
    const on = isFavorite(item.macroId);
    fav.textContent = on ? "★" : "☆";
    fav.classList.toggle("on", on);
  };
  paintFav();
  fav.title = "Ulubione";
  fav.addEventListener("click", e => {
    e.stopPropagation();
    const on = !isFavorite(item.macroId);
    // Painted at once so the tap feels answered, then corrected by the GM's next
    // snapshot — which is the only thing that knows what was actually stored.
    fav.textContent = on ? "★" : "☆";
    fav.classList.toggle("on", on);
    toggleFavorite(item.macroId, item.name, on);
  });

  const grab = document.createElement("button");
  grab.type = "button";
  grab.className = "grab";
  grab.textContent = "⠿ przeciągnij";
  grab.addEventListener("pointerdown", e => startDrag(e, tileEl));

  wrap.append(size, del, lock, params, fav, grab);
  return wrap;
}

/**
 * Recover a tile's declared parameters from its element, for commitOrder's last
 * resort. Never throws: an unreadable attribute means "we do not know", and the
 * item is rebuilt without parameters rather than not rebuilt at all.
 * @param {HTMLElement} el
 * @returns {object[]}
 */
function readParamsAttr(el) {
  if ( !el.dataset.params ) return [];
  try {
    const parsed = JSON.parse(el.dataset.params);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Which group holds this item right now? Asks the DOM first, since that is what
 * the user is looking at, and falls back to a scan by identity.
 * @param {object} item
 * @param {HTMLElement} tileEl
 * @returns {object|null}
 */
function ownerOf(item, tileEl) {
  const groups = state.groups ?? [];
  const id = tileEl.closest(".tiles")?.dataset.groupId;
  const byDom = groups.find(g => g.id === id);
  if ( byDom?.items.includes(item) ) return byDom;
  return groups.find(g => g.items.includes(item)) ?? null;
}

/* ---------- guarded macros ---------- */

/**
 * Every hold counting down right now: pointerId -> its record.
 *
 * A hold belongs to a *pointer*, not to an element. One finger makes it, that same
 * finger ends it, and nothing else on the glass may speak for it — so the pointer
 * is the key, and the element it is painted on is carried in the record for the
 * two places that need it (holdWatch, which cancels by node, and start(), which
 * refuses to open a second countdown on a tile that already has one).
 *
 * Keying by element was the bug: a second finger on the same guarded tile wrote its
 * own entry over the first one, and the first timer — still armed, now unreachable
 * from this map — ran 650 ms later with nothing on the glass to stop it. A pointerId
 * is unique for the life of a contact, so an entry can only ever be replaced by the
 * very pointer that owns it, and start() stops what it replaces before writing.
 * @type {Map<number, {el: HTMLElement, timer: number, fired: boolean, stop: () => void}>}
 */
const holds = new Map();

/**
 * The pointer a hold is filed under.
 *
 * Pointer events always carry a pointerId; the fallback only keeps a synthetic
 * event without one from filing every hold under `undefined`, which would make two
 * such holds collide exactly the way elements used to.
 * @param {PointerEvent} e
 * @returns {number}
 */
function holdKey(e) {
  return e.pointerId ?? -1;
}

/**
 * Is this element already counting down under some pointer?
 * @param {HTMLElement} el
 * @returns {boolean}
 */
function heldAlready(el) {
  for ( const hold of holds.values() ) if ( hold.el === el ) return true;
  return false;
}

/**
 * A hold whose element is taken out of the page is over, whoever took it away and
 * wherever they put it back.
 *
 * This is the invariant, and it is expressed here once rather than as a call at the
 * top of every function that rebuilds a list. A hold that outlives its element
 * still fires: the detached node never receives the pointerup that would have
 * cancelled it — a finger holds *implicit pointer capture* on the element, and the
 * capture is released with the element, silently, with no pointercancel and (unlike
 * a mouse, which is handed pointerleave when its hover target is removed) no
 * boundary event either — so 650 ms later the timer runs for real. That is a macro
 * the GM did not fire, a scene activated under the whole table, or an encounter
 * deleted, on a finger that was already lifted.
 *
 * Four rebuilders could detach a held row today (render, renderPickList,
 * renderPanel, renderCombat) and a fifth sheet is a fifth chance to forget. An
 * observer cannot forget: it watches the DOM, not callers.
 *
 * MutationObserver records are delivered at the end of the task that caused them,
 * so cancellation always beats the 650 ms timer. The observer is connected only
 * while a hold is actually counting down — the rest of the time, which is nearly
 * all of it, the board pays nothing for it. It watches documentElement rather than
 * body so that replacing the body itself is a removal too.
 */
const holdWatch = new MutationObserver(records => {
  for ( const record of records ) {
    for ( const gone of record.removedNodes ) {
      // The records, not isConnected: a rebuilder that *moves* a held row — removes
      // it and puts it back somewhere else in the same task, which is what any
      // reorder-in-place does — leaves it connected again by the time this callback
      // runs, so asking the node whether it is in the page answers "yes" and the
      // hold survives a list that changed under the finger. The record is the honest
      // account of what happened: this node left its place, whatever came after.
      for ( const hold of [...holds.values()] ) {
        if ( (gone === hold.el) || gone.contains?.(hold.el) ) hold.stop();
      }
    }
  }
});

/**
 * Abandon every hold in progress.
 *
 * Still needed next to holdWatch, and not a duplicate of it: a sheet closes by
 * being *hidden*, not emptied, so its rows stay in the document with the finger
 * still on them and no removal for the observer to see. This is the deliberate
 * "whatever is being held, stop" — the observer is the safety net under it.
 */
function cancelHolds() {
  for ( const hold of [...holds.values()] ) hold.stop();
}

/**
 * A guarded macro needs a deliberate hold. A stray tap only explains itself —
 * which is the whole point of marking a macro dangerous.
 *
 * Takes a callback rather than a tile so the find sheet can use the same guard on
 * its own rows. A search result must not be a way around a lock the GM set, and
 * reimplementing the hold for it would have been the way to end up with two
 * subtly different ones.
 * @param {HTMLElement} tileEl  The element the gesture is made on and painted on.
 * @param {() => void} run      What a completed hold does.
 */
function attachHold(tileEl, run) {
  const start = e => {
    if ( e.button !== undefined && e.button !== 0 ) return;
    // A control that opted out is not the guard's business. The star on a find
    // row sits inside the row — it has to, so the hold bar can span the whole
    // width — and pressing it must not start a countdown, paint a bar, and then
    // scold the user for letting go of a button they never held.
    if ( e.target?.closest?.("[data-nohold]") ) return;
    const pid = holdKey(e);
    // Starting is idempotent: this pointer can only be holding one thing at a time,
    // so whatever it was holding is cancelled here rather than left armed with no
    // entry pointing at it. Nothing may be overwritten silently.
    holds.get(pid)?.stop();
    // A tile is held by one pointer, the one that started it. Multi-touch is normal
    // on a tablet — a palm, a stray thumb, a second finger landing mid-hold — and
    // none of those is a second opinion about a guarded macro: they do not restart
    // the countdown, they do not shorten it, and their lift does not complete it.
    // The finger that began the hold is the only one that can finish it.
    if ( heldAlready(tileEl) ) return;

    /** @type {{el: HTMLElement, timer: number, fired: boolean, stop: () => void}} */
    const hold = { el: tileEl, timer: 0, fired: false, stop: () => {} };
    hold.stop = () => {
      clearTimeout(hold.timer);
      hold.timer = 0;
      // By identity, never by key alone: a stop() that arrives late (an observer
      // record, a cancelHolds during run()) must not evict the hold some newer
      // press already filed under the same pointer.
      if ( holds.get(pid) === hold ) holds.delete(pid);
      if ( !holds.size ) holdWatch.disconnect();
      tileEl.classList.remove("holding");
    };

    // Connected on the first hold and dropped again with the last, so the page is
    // not observing every list rebuild it makes for the sake of a gesture nobody
    // is making. See holdWatch.
    if ( !holds.size ) holdWatch.observe(document.documentElement, { childList: true, subtree: true });
    holds.set(pid, hold);
    tileEl.style.setProperty("--hold-ms", `${HOLD_MS}ms`);
    tileEl.classList.add("holding");
    hold.timer = setTimeout(() => {
      hold.fired = true;
      // The hold paid off — the ascending double-tap is the "you may let go" cue.
      // It cannot move into the pointerdown gesture: the cue *means* "650 ms have
      // passed", and pre-arming a pattern with a leading delay would not save the
      // iOS fallback either, because haptics.mjs only clicks its switch inside the
      // gesture when the pattern starts at 0 ms — a leading delay defers that
      // click to a rAF tick, just as far outside the gesture as this timer. The
      // Vibration API path needs only sticky activation, so it does buzz here;
      // `haptic: false` stops fire()'s light tap from replacing this pattern,
      // since navigator.vibrate only ever plays one at a time.
      haptics.trigger("success");
      // The callback is launch(), not fire(): a guarded tile that also asks for
      // values still has to ask. See the note on launch() for why the hold is
      // first, and runFind() for the sheet's version of the same order.
      run();
      hold.stop();
    }, HOLD_MS);
  };

  /**
   * The hold this event's pointer owns on this tile, if it still owns one.
   * Anything else — another finger's lift, a stale event, a pointer whose hold has
   * already fired or been cancelled — is not ours to end.
   * @param {PointerEvent} e
   * @returns {object|null}
   */
  const ownHold = e => {
    const hold = holds.get(holdKey(e));
    return (hold?.el === tileEl) ? hold : null;
  };

  tileEl.addEventListener("pointerdown", start);
  tileEl.addEventListener("pointerup", e => {
    const hold = ownHold(e);
    // No hold under this pointer means there is nothing to scold anyone about: it
    // is the second finger of a two-finger press letting go, or the release that
    // follows a countdown that already paid off.
    if ( !hold ) return;
    hold.stop();
    if ( !hold.fired ) showToast("Przytrzymaj, żeby odpalić");
  });
  const abandon = e => ownHold(e)?.stop();
  tileEl.addEventListener("pointercancel", abandon);
  tileEl.addEventListener("pointerleave", abandon);
}

/* ---------- drag to reorder ---------- */

/** pointerId -> detach(), one entry per drag in flight. Non-empty means "busy". */
const drags = new Map();

/** Drop every drag in progress without committing; see the note in render(). */
function abortDrags() {
  for ( const detach of [...drags.values()] ) detach();
}

function startDrag(event, tileEl) {
  event.preventDefault();
  event.stopPropagation();
  const pid = event.pointerId;
  if ( drags.has(pid) ) return;
  tileEl.classList.add("dragging");
  tileEl.setPointerCapture?.(pid);

  const move = e => {
    // Every pointer on the screen delivers pointermove to the document. Without
    // this test a second finger anywhere on the board drives *this* tile, and its
    // pointerup ends this drag as well as its own.
    if ( e.pointerId !== pid ) return;
    e.preventDefault();
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const overTile = under?.closest?.(".pad");
    const overList = under?.closest?.(".tiles");
    // Tick only when the tile actually lands somewhere new — a pointermove that
    // re-inserts it where it already sits would buzz on every frame of the drag.
    const wasAfter = tileEl.nextSibling, wasIn = tileEl.parentElement;
    if ( overTile && (overTile !== tileEl) ) {
      const rect = overTile.getBoundingClientRect();
      const after = (e.clientX - rect.left) > rect.width / 2;
      overTile.parentElement.insertBefore(tileEl, after ? overTile.nextSibling : overTile);
    } else if ( overList && !overList.contains(tileEl) ) {
      overList.append(tileEl);
    }
    if ( (tileEl.nextSibling !== wasAfter) || (tileEl.parentElement !== wasIn) ) haptics.trigger("selection");
  };

  const detach = () => {
    drags.delete(pid);
    tileEl.classList.remove("dragging");
    if ( tileEl.hasPointerCapture?.(pid) ) tileEl.releasePointerCapture(pid);
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", end);
    document.removeEventListener("pointercancel", end);
  };

  const end = e => {
    if ( e && (e.pointerId !== pid) ) return;
    detach();
    commitOrder();
  };

  drags.set(pid, detach);
  document.addEventListener("pointermove", move, { passive: false });
  document.addEventListener("pointerup", end);
  document.addEventListener("pointercancel", end);
}

/**
 * Read the DOM back into the model after a drag.
 * @returns {boolean} Whether any group's order actually changed. Merely touching
 *   the grab handle must not mark the board dirty: dirty blocks every incoming
 *   state for the rest of the session and forces a save when edit mode closes.
 */
function commitOrder() {
  let changed = false;
  for ( const g of state.groups ?? [] ) {
    const list = grid.querySelector(`.tiles[data-group-id="${CSS.escape(g.id)}"]`);
    if ( !list ) continue;

    const seen = new Set();
    const next = [];
    for ( const el of list.querySelectorAll(".pad") ) {
      // `_item` is the object the tile was built from, so even an element that
      // outlived its render pass still carries its real name, image and lock. The
      // literal is a genuine last resort and must not invent `confirm: false` for
      // what may well be a guarded macro — that silently makes a 🔒 one-tap.
      const item = tileItems.get(el.dataset.itemKey) ?? el._item ?? {
        macroId: el.dataset.macroId,
        name: el.querySelector(".nm")?.textContent ?? el.dataset.macroId,
        size: el.dataset.size ?? "1x1",
        confirm: el.dataset.confirm === "1",
        params: readParamsAttr(el)
      };
      // The same object twice means one tile got duplicated in the DOM, never two
      // distinct macros: a repeat of the same macro is a separate item object.
      if ( seen.has(item) ) continue;
      seen.add(item);
      next.push(item);
    }

    if ( (next.length !== g.items.length) || next.some((it, i) => it !== g.items[i]) ) {
      g.items = next;
      changed = true;
    }
  }
  if ( changed ) dirty = true;
  return changed;
}

/* ---------- edit mode plumbing ---------- */

/**
 * A copy of the arrangement that nothing on this page holds a reference into.
 *
 * JSON rather than structuredClone: every object in here arrived as JSON in a
 * snapshot frame or was built out of one by the editor, so the round trip is
 * lossless by construction — and it is the same round trip saveLayout already
 * makes of the same data. `img` is a string, `params` are plain objects, and
 * nothing carries a Date, a Map or a cycle.
 * @returns {object[]|null} Null when there is nothing coherent to remember.
 */
function snapshotGroups() {
  try {
    return JSON.parse(JSON.stringify(state.groups ?? []));
  } catch {
    // Something in the board is not JSON, which means the save would have failed
    // anyway. A null baseline is what disarms the discard offer — see askLeave.
    return null;
  }
}

editBtn.addEventListener("click", () => {
  // Leaving with work on the board is a question, not a tap: until it is answered
  // the page stays in edit mode holding the edit, exactly as it does while a
  // refused save is being reconsidered.
  if ( editing && dirty ) return askLeave();
  editing = !editing;
  // Entering edit mode arms a destructive surface, so it lands harder than leaving it.
  haptics.trigger(editing ? "rigid" : "soft");
  // What is on screen at this moment is what is about to be edited, so this is
  // where the edit gets its board. Not read again at save time: by then the GM may
  // have moved, and "which board did I edit" would answer "the one they are on
  // now" — which is the whole defect.
  if ( editing ) {
    editBoard = activeBoard;
    // And what it is an edit *of*, so leaving can offer to throw it away and mean
    // it. Taken here rather than at the first change: by then the change has
    // already been written onto the item.
    editSnapshot = snapshotGroups();
  }
  render();
});

/**
 * Ask what to do with an edit on its way out.
 *
 * Only ever reached with `dirty` set, so there is always something to lose. The
 * board is named because the answer is about that board and the GM may have three
 * scenes' worth of them.
 */
function askLeave() {
  haptics.trigger("selection");
  const label = editBoard?.label ?? activeBoard?.label ?? "";
  leaveWhat.textContent = label
    ? `Układ „${label}” ma zmiany, których MG jeszcze nie dostał.`
    : "Ten układ ma zmiany, których MG jeszcze nie dostał.";
  // A discard with no baseline would be a button that silently does nothing, so it
  // is taken away instead — leaving "Zapisz" and the scrim, which is exactly the
  // behaviour this page had before the question existed.
  $("#leaveDiscard").hidden = !editSnapshot;
  leaveSheet.hidden = false;
}

/** Put the question away and stay where we are: still editing, still dirty. */
function closeLeave() {
  leaveSheet.hidden = true;
}

$("#leaveSave").addEventListener("click", () => {
  closeLeave();
  haptics.trigger("soft");
  editing = false;
  // Exactly the order the auto-save had: `editing` is already false when the save
  // goes up, so a refusal arriving later can put the page back into edit mode
  // through strandEdit — including the refusal saveLayout raises by itself when the
  // GM has moved to another board.
  saveLayout();
  render();
});

$("#leaveDiscard").addEventListener("click", () => {
  closeLeave();
  const undone = state.groups;
  const back = editSnapshot;
  if ( !back ) return;                   // askLeave hides the button in this case
  haptics.trigger("error");              // it lands like a delete, because it is one
  state.groups = back;
  // Re-taken from what was just restored: the same objects must not be the baseline
  // *and* the live board, or the next edit would quietly rewrite the way back.
  editSnapshot = snapshotGroups();
  dirty = false;
  editing = false;
  render();
  // The same offer every other destructive tap on this page makes, through the same
  // toast: seven seconds to notice that the wrong answer was given. It hands the
  // work back and re-opens edit mode, because that is where it was.
  showToast("Zmiany odrzucone", true, () => {
    state.groups = undone;
    dirty = true;
    editing = true;
    render();
    showToast("Zmiany przywrócone — nadal w edycji");
  });
});

// The scrim means "I did not mean to leave". Unlike the picker's find mode this is
// a question rather than a list, but the safe answer is the one that changes
// nothing — so dismissing keeps both the edit and edit mode.
leaveSheet.addEventListener("click", e => {
  if ( e.target === leaveSheet ) closeLeave();
});

saveBtn.addEventListener("click", () => saveLayout());

/**
 * Put an edit back in the user's hands after a save that did not happen.
 *
 * The tablet is holding the only copy: `state.groups` is the edit, and it is only
 * shielded from an incoming snapshot while the page is editing and dirty. A
 * refusal that arrives after "Gotowe" therefore has to put both back, or the next
 * frame from the GM quietly overwrites the work with the board they are on.
 * @param {string} message  Why, in one line, for the toast.
 */
function strandEdit(message) {
  dirty = true;
  haptics.trigger("error");
  showToast(message, true);
  if ( editing ) return;
  editing = true;
  render();
}

/** Saves waiting for the GM's verdict: our own reqId -> {timer, sent: the groups that went up}. */
const saves = new Map();
/** Saves already reported as stored whose verdict can still arrive (a GM tab slower than SAVE_ACK_MS). */
const lateSaves = new Map();
/** The last board step a verdict confirmed: `{key, from, to}` revisions, or null. */
let savedStep = null;
/** Layout POSTs not answered yet: the edit is still only here, before there is a verdict to wait for. */
let posting = 0;

/**
 * How long to wait for a console to say whether it took the layout.
 *
 * A console older than that acknowledgement never answers, and the relay's 202
 * was the only verdict there ever was — so after this the save is reported the way
 * it always was. Long enough to cover a round trip to a GM on the far end of a
 * hotel wifi, short enough that nobody is left watching "Zapisuję…".
 */
const SAVE_ACK_MS = 4000;

/**
 * Wait for the verdict on one save, and settle it either way.
 * @param {string} reqId
 * @param {object[]|null} sent  The board as it was when this save went up.
 */
function awaitSave(reqId, sent) {
  showToast("Zapisuję…");
  // `key` / `rev`: the board version this save was made from. `before`: the baseline to go back to if a
  // late verdict turns out to be a refusal.
  const save = { sent, before: editSnapshot, key: editBoard?.key, rev: editBoard?.rev };
  save.timer = setTimeout(() => {
    saves.delete(reqId);
    lateSaves.set(reqId, save);
    setTimeout(() => lateSaves.delete(reqId), CALL_TIMEOUT_MS);
    acceptSave(sent);
    showToast("Układ zapisany");
  }, SAVE_ACK_MS);
  saves.set(reqId, save);
}

/**
 * The GM has `sent` now, so that is what a later "Odrzuć" falls back to. A change
 * made while the verdict was on its way is not in it and stays unsaved.
 * @param {object[]|null} sent
 */
function acceptSave(sent) {
  dirty = editing && (JSON.stringify(state.groups ?? []) !== JSON.stringify(sent));
  editSnapshot = sent;
}

/**
 * Claim the result of a save, if that is what this is.
 *
 * Deliberately not `track()`/`inflight`: a save is not a macro run — it paints no
 * tile, buzzes nothing on success and must not be reported as a macro that never
 * came back. All it shares with a fire is the round trip.
 * @param {object} data  A `result` frame.
 * @returns {boolean}    True when it belonged to a save.
 */
function takeSave(data) {
  const late = lateSaves.get(data?.reqId);
  const save = saves.get(data?.reqId) ?? late;
  if ( save === undefined ) return false;
  clearTimeout(save.timer);
  saves.delete(data.reqId);
  lateSaves.delete(data.reqId);
  if ( !data.ok ) {
    // A late refusal: the page has been treating the edit as saved, and a snapshot may have replaced it.
    if ( late ) {
      // By now another board may be under edit: it must not receive this one's tiles or way back.
      if ( editBoard?.key !== save.key ) {
        showToast(`Nie zapisano: ${data.text || "konsola odrzuciła układ"}`, true);
        return true;
      }
      if ( !dirty ) {
        state.groups = JSON.parse(JSON.stringify(save.sent));
        render();
      }
      editSnapshot = save.before;
    }
    // Refused only because our own earlier save moved the board on while this one was in the air
    // (both left from the same revision): send it again from the revision that save produced.
    if ( save.rev && (savedStep?.key === save.key) && (savedStep.from === save.rev)
      && (editBoard?.rev === savedStep.to) ) {
      dirty = true;
      saveLayout();
      return true;
    }
    strandEdit(`Nie zapisano: ${data.text || "konsola odrzuciła układ"}`);
    return true;                         // claimed either way; it was still a save
  }
  // A late one was already accepted when it timed out; only the board identity is news.
  if ( !late ) acceptSave(save.sent);
  // Onto what the console actually stored, fingerprint and all: it sanitises on
  // the way in, so only it can say what the board now looks like — and without
  // that the next save of this same session would be refused as stale.
  if ( data.layout?.key ) {
    savedStep = { key: data.layout.key, from: save.rev, to: String(data.layout.rev ?? "") };
    // A late verdict must not wind a newer identity back.
    if ( late && ((editBoard?.key !== save.key) || (editBoard?.rev !== save.rev)) ) return true;
    editBoard = {
      key: data.layout.key,
      label: (editBoard?.key === data.layout.key) ? editBoard.label : (activeBoard?.label ?? data.layout.key),
      rev: String(data.layout.rev ?? "")
    };
  }
  if ( !late ) showToast("Układ zapisany");
  return true;
}

async function saveLayout() {
  // Refused here rather than sent to be refused there: this page already knows the
  // GM has moved on, the edit was made against a board that is no longer in front
  // of them, and a save that landed would overwrite an arrangement nobody was
  // editing. The work stays, and stays saveable the moment that scene is back.
  if ( editBoard && activeBoard && (editBoard.key !== activeBoard.key) ) {
    return strandEdit(`Nie zapisano: „${editBoard.label}” nie jest już aktywna (MG jest na „${activeBoard.label}”)`);
  }
  const groups = (state.groups ?? []).map(g => ({
    id: g.id,
    name: g.name,
    items: g.items.map(i => {
      const out = { macroId: i.macroId, size: i.size ?? "1x1", confirm: !!i.confirm };
      // Sent only when there is something to declare, so an ordinary board goes up
      // exactly as it always did. Half-typed rows are dropped here rather than
      // sent for the GM to drop: the editor has already shown them in red, and a
      // parameter with no name is not a parameter.
      const params = usableParams(i.params);
      if ( params.length ) out.params = params;
      return out;
    })
  }));
  // Ours, and only ever seen again on the way back — the relay routes on an id of
  // its own, exactly as it does for a fire.
  const reqId = newId();
  const sent = snapshotGroups();
  posting++;
  try {
    const res = await fetch("/api/layout", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        reqId,
        groups,
        // Which board this arrangement *is*, so the console can write it to that
        // board or refuse. Absent when the console never published one, which is
        // the older behaviour on both ends: write it to whatever is active.
        ...(editBoard ? { board: { key: editBoard.key, rev: editBoard.rev } } : {})
      })
    });
    if ( !res.ok ) throw await refusal(res);
    // `dirty` deliberately stays set until the verdict: until then this page is
    // still the only place the edit exists, and dropping the flag early is what
    // would let an incoming snapshot overwrite a save that was never accepted.
    awaitSave(reqId, sent);
  } catch ( err ) {
    // A save that never left the tablet and one the relay refused are different
    // news, and `err.message` used to print the browser's own English for the
    // first. The edit is still here and still dirty either way, so the line says
    // which of the two it was and leaves the work alone. Back into edit mode, or
    // after "Gotowe" the next snapshot from the GM would overwrite it.
    strandEdit(`Nie zapisano: ${relayReason(err) || "brak połączenia — spróbuj jeszcze raz"}`);
  } finally {
    posting--;
  }
}

/* ---------- macro picker / find sheet ---------- */

/*
 * One sheet, two jobs.
 *
 * "add" is what it has always been: opened from a group's + makro in edit mode,
 * a tap puts the macro on the board. "find" is the session-time half — the whole
 * library, searchable, with favourites and recents on top, and a tap *fires*
 * without touching the arrangement at all. They share a surface because they are
 * the same question ("which macro?") asked for two reasons, and because a second
 * modal tier for the same list would be a second thing to learn under pressure.
 */

function openPicker(groupId) {
  pickMode = "add";
  pickTarget = groupId;
  pickTitle.textContent = "Dodaj makro";
  pickSearch.placeholder = "Szukaj…";
  pickSearch.value = "";
  picker.hidden = false;
  renderPickList();
  pickSearch.focus();
}

/**
 * Open the sheet in find mode.
 *
 * Reachable from the header, from `/` and from ctrl/⌘-K, dismissible with Escape,
 * the scrim, the close button, or by firing something — because this is used
 * mid-sentence and every extra beat is a beat the table waits through.
 */
function openFind() {
  if ( editing || !token ) return;
  pickMode = "find";
  pickTarget = null;
  pickTitle.textContent = "Szukaj i odpal";
  pickSearch.placeholder = "Nazwa makra…";
  pickSearch.value = "";
  picker.hidden = false;
  renderPickList();
  // Deliberately not focused, unlike the add-mode open above. On a tablet a focused
  // field raises the keyboard, and the keyboard takes the bottom half of the sheet —
  // which is exactly where the favourites and the recents are, i.e. the rows this
  // sheet is opened for nine times out of ten. Tapping the field is one tap for the
  // tenth; having to dismiss a keyboard to see a starred macro is one tap for the
  // other nine, at the moment the table is waiting. Add mode keeps the focus: there
  // the list is the whole library and typing is how anybody finds anything in it.
}

/** The only way the sheet closes, so a row hold can never outlive it. */
function closePicker() {
  // Same reason render() calls it: a hold whose element is about to go away still
  // fires 650 ms later, and it would fire into a sheet nobody is looking at.
  cancelHolds();
  picker.hidden = true;
  pickMode = "add";
}

findBtn.addEventListener("click", () => {
  haptics.trigger("selection");
  openFind();
});

$("#pickClose").addEventListener("click", closePicker);
pickSearch.addEventListener("input", renderPickList);

// Tap-outside-to-dismiss, in find mode only. In add mode the sheet is a step in
// an edit the user started deliberately, and it has always taken a deliberate
// close; find mode is the opposite — it exists to be got rid of.
picker.addEventListener("click", e => {
  if ( (pickMode === "find") && (e.target === picker) ) closePicker();
});

/**
 * A library entry's display name. The GM's snapshot is not guaranteed to carry
 * one — a macro can be renamed to nothing, and a compendium entry may arrive
 * without the field at all — and `undefined.toLowerCase()` in the filter threw,
 * which left the whole list frozen on its previous contents.
 * @param {object} m
 * @returns {string}
 */
function macroLabel(m) {
  const name = typeof m?.name === "string" ? m.name.trim() : "";
  return name || "(bez nazwy)";
}

function renderPickList() {
  const q = pickSearch.value.trim().toLowerCase();
  const all = state.library ?? [];
  const matches = m => !q || macroLabel(m).toLowerCase().includes(q);

  if ( pickMode === "add" ) {
    repaint(pickList, all.filter(matches).slice(0, 200).map(addRow));
    return;
  }

  // Both lists are stored as bare ids, so they are resolved against the library
  // the GM is publishing right now: a macro that was deleted, renamed, or that
  // the GM can no longer execute simply is not in `byId` and drops out by itself.
  const byId = new Map(all.map(m => [m.id, m]));
  const favorites = (state.favorites ?? []).map(id => byId.get(id)).filter(m => m && matches(m));
  const shown = new Set(favorites.map(m => m.id));

  const recents = [];
  for ( const entry of recent ) {
    const m = byId.get(entry.id);
    // Deduplicated across sections rather than repeated: a starred macro fired a
    // minute ago would otherwise fill three rows of a sheet meant to be scanned.
    if ( !m || !matches(m) || shown.has(m.id) ) continue;
    shown.add(m.id);
    recents.push(m);
  }
  const rest = all.filter(m => matches(m) && !shown.has(m.id)).slice(0, 200);

  const parts = [];
  // Favourites first, always — that is what makes them favourites. Recents next,
  // because "again" is the commonest thing asked of a console mid-session, and
  // the library last, where a search that names something goes looking anyway.
  if ( favorites.length ) parts.push(sectionRow("Ulubione"), ...favorites.map(fireRow));
  if ( recents.length ) parts.push(sectionRow("Ostatnie"), ...recents.map(fireRow));
  if ( rest.length ) parts.push(sectionRow(q ? "Wyniki" : "Wszystkie"), ...rest.map(fireRow));
  if ( !parts.length ) parts.push(noticeRow(q ? "Nic nie pasuje" : "Brak makr do odpalenia"));
  repaint(pickList, parts);
}

/** A row that puts the macro on the board — the sheet's original behaviour. */
function addRow(m) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "row";
  if ( m.img ) {
    const img = document.createElement("img");
    img.src = m.img;
    img.alt = "";
    row.append(img);
  }
  const span = document.createElement("span");
  span.textContent = macroLabel(m);
  row.append(span);
  row.addEventListener("click", () => {
    const group = state.groups.find(g => g.id === pickTarget);
    if ( group ) {
      group.items.push({ macroId: m.id, name: macroLabel(m), img: m.img, size: "1x1", confirm: false });
      dirty = true;
    }
    closePicker();
    render();
  });
  return row;
}

/** @param {string} text */
function sectionRow(text) {
  const head = document.createElement("div");
  head.className = "grp";
  head.textContent = text;
  return head;
}

/** @param {string} text */
function noticeRow(text) {
  const note = document.createElement("div");
  note.className = "none";
  note.textContent = text;
  return note;
}

/**
 * A notice the GM can do something about: what went wrong, and the one tap that
 * tries again.
 *
 * Built out of the control sheets' own row and button, not a new kind of thing —
 * it stands where a listing was going to stand, so it has to sit in the same
 * rhythm as the rows around it.
 * @param {string} text
 * @param {() => void} onRetry
 * @returns {HTMLElement}
 */
function retryRow(text, onRetry) {
  const row = document.createElement("div");
  // `failed`, because it is one: the line stood in plain body white among rows that
  // had worked, and a sheet whose listing never arrived looked like a sheet still
  // loading. See .ctrl .row.failed.
  row.className = "row track failed";

  const label = document.createElement("span");
  label.className = "t";
  label.style.flex = "1";
  label.textContent = text;

  const act = document.createElement("button");
  act.type = "button";
  act.className = "act";
  act.textContent = "↻ ponów";
  // A viewer cannot ask the question in the first place, so it must not be offered
  // the button that asks it again — exactly as every other control here is gated.
  act.disabled = !canAct();
  act.addEventListener("click", () => {
    haptics.trigger("selection");
    onRetry();
  });

  row.append(label, act);
  return row;
}

/** Is this macro on the GM's favourites list? */
function isFavorite(macroId) {
  return (state.favorites ?? []).includes(macroId);
}

/**
 * The first tile on the *current* board carrying this macro, or null.
 *
 * Mirrors findBoardItem() in scripts/gm-console.mjs, which is what the GM will
 * resolve the same request against — so a search result that has a tile fires as
 * that tile, with its parameters, its guard and its locator, and the board keeps
 * being the authority on what the macro means here.
 * @param {string} macroId
 * @returns {object|null}
 */
function boardItemFor(macroId) {
  for ( const group of state.groups ?? [] ) {
    const found = (group.items ?? []).find(it => it.macroId === macroId);
    if ( found ) return found;
  }
  return null;
}

/**
 * The live element for a model item, so a search-fired tile lights up on the
 * board behind the sheet exactly as if it had been tapped there.
 * @param {object} item
 * @returns {HTMLElement|null}
 */
function tileElementFor(item) {
  for ( const el of grid.querySelectorAll(".pad") ) {
    if ( ((tileItems.get(el.dataset.itemKey) ?? el._item) === item) ) return el;
  }
  return null;
}

/**
 * One row in find mode: run on the left, star on the right.
 *
 * A `div` rather than a button, because the star has to be tappable without the
 * tap passing through to "fire this". The hold bar is a sibling of both, so it
 * spans the row the way .pad__hold spans a tile.
 * @param {object} m  A library entry.
 * @returns {HTMLElement}
 */
function fireRow(m) {
  const row = document.createElement("div");
  row.className = "row";

  const go = document.createElement("button");
  go.type = "button";
  go.className = "go";
  if ( m.img ) {
    const img = document.createElement("img");
    img.src = m.img;
    img.alt = "";
    img.addEventListener("error", () => img.remove());
    go.append(img);
  }
  const span = document.createElement("span");
  span.textContent = macroLabel(m);
  go.append(span);

  // The same two marks a tile wears, and they mean the same things: 🔒 this needs
  // a hold, ⚙ this normally asks for values. `confirm` and `asks` are the GM's
  // verdict gathered across every board (macroTraits in scripts/boards.mjs), never
  // this device's guess.
  const marks = `${m.confirm ? "🔒" : ""}${m.asks ? "⚙" : ""}`;
  if ( marks ) {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = marks;
    go.append(badge);
  }

  const star = document.createElement("button");
  star.type = "button";
  star.className = "star";
  // See attachHold: on a guarded row the hold listens on the row itself, and this
  // button is inside it.
  star.dataset.nohold = "1";
  const on = isFavorite(m.id);
  star.textContent = on ? "★" : "☆";
  star.classList.toggle("on", on);
  star.title = "Ulubione";
  star.addEventListener("click", e => {
    e.stopPropagation();
    const next = !isFavorite(m.id);
    // Optimistic, then corrected by the GM's next snapshot — which is the only
    // party that knows whether the write actually landed.
    star.textContent = next ? "★" : "☆";
    star.classList.toggle("on", next);
    toggleFavorite(m.id, macroLabel(m), next);
  });

  row.append(go, star);

  if ( m.confirm ) {
    const bar = document.createElement("span");
    bar.className = "hold";
    row.append(bar);
    // Painted on the row so the bar spans it, driven by pointer events that
    // bubble up from the button — the same gesture a guarded tile takes.
    attachHold(row, () => runFind(m, false));
  } else {
    go.addEventListener("click", () => runFind(m, true));
  }
  return row;
}

/**
 * Fire a search result.
 *
 * Two paths, and which one is taken is decided by the board, not by the sheet.
 * If the macro already has a tile here, this fires *that tile* — same prompt,
 * same locator, same guard, the whole existing launch() path — so search becomes
 * a way of finding a tile you cannot see rather than a second way of running a
 * macro, and nothing about the board's semantics is bypassed.
 *
 * Only a macro with no tile on this board takes the search path proper: no
 * values, no locator, `via: "search"`, and the GM's console authorises it against
 * its own published library instead of its own board. See the long note in
 * executeMacro() in scripts/gm-console.mjs for why that is safe.
 *
 * A parameterised macro reached that way runs with *nothing* — the declaration
 * lives on a tile and there is no tile, so there is no schema to prompt against
 * and the GM refuses any values a search fire tries to carry. The macro sees the
 * same empty scope a plain tile has always given it, and the toast says so rather
 * than letting the GM believe they fired the tile version.
 * @param {object} m        The library entry.
 * @param {boolean} haptic  False when a completed hold already played its cue.
 */
function runFind(m, haptic) {
  closePicker();
  const item = boardItemFor(m.id);
  if ( item ) return launch(item, tileElementFor(item), { haptic });
  // Carried on the call rather than toasted now — see track(). Otherwise the
  // result arrives a heartbeat later and paints over the one thing the GM needed
  // to read, which is that this was not the tile version of the macro.
  const note = m.asks ? "bez parametrów — o wartości pyta tylko kafelek" : "";
  fire({ macroId: m.id, name: macroLabel(m) }, null, { haptic, via: "search", note });
}

/* ---------- console commands ---------- */

/**
 * Answers still expected from the GM, by request id — see takeAnswer.
 * @type {Map<string, (data: object) => void>}
 */
const answers = new Map();

/**
 * Claim a result frame that is an answer to a question rather than a verdict.
 *
 * Kept separate from `inflight` on purpose: an in-flight call owns a tile, a
 * timeout, a colour and a buzz, and a listing owns none of those. It is also why
 * nothing here is toasted — the GM asked for a list and is looking at where it
 * goes.
 * @param {object} data
 * @returns {boolean}  Whether this frame was consumed here.
 */
function takeAnswer(data) {
  const handler = answers.get(data?.reqId);
  if ( !handler ) return false;
  answers.delete(data.reqId);
  try {
    handler(data);
  } catch {
    // A malformed answer is a panel that does not update, never a page that stops.
  }
  return true;
}

/**
 * Send one console command.
 *
 * Deliberately not queued the way a macro tap is. A fire parked while the GM is
 * away is still the thing the GM wanted; "activate the tavern" or "stop the
 * music" delivered ten minutes later, after the table has moved on, is not — it
 * is a scene change nobody asked for at a moment nobody chose. So this refuses
 * while the GM is offline and says so.
 * @param {string} name                 One of the CMD_* names.
 * @param {object} [payload]
 * @param {object} [options]
 * @param {(data: object) => void} [options.onAnswer]  Consume the result frame
 *                                                     instead of toasting it.
 * @param {(() => void)} [options.onGiveUp]  The answer is not coming: either it
 *                                      expired unanswered or the send itself was
 *                                      refused. Only meaningful beside onAnswer,
 *                                      and called at most once — whichever of the
 *                                      two happens first claims the request.
 * @param {string} [options.fail]       A more specific line for the failure toast.
 * @param {boolean} [options.report]    Track the round trip so the GM's verdict is
 *                                      toasted and timed, exactly as a macro's is.
 *                                      Off for a command whose real confirmation is
 *                                      the next state frame (a star), and for one
 *                                      that answers with data (a listing).
 * @returns {Promise<boolean>}  Whether the relay accepted it.
 */
async function sendCommand(name, payload = {}, { onAnswer, onGiveUp, fail = "", report = true } = {}) {
  if ( !gmOnline ) {
    haptics.trigger("error");
    showToast("MG offline — konsola nie odpowiada", true);
    onGiveUp?.();
    return false;
  }
  const reqId = newId();
  if ( onAnswer ) {
    // A refusal (`ok: false`: the GM's stream dropped, the command threw) arrives on the
    // same frame as an answer and carries none of its fields, so it is a give-up, said aloud.
    answers.set(reqId, data => {
      if ( data?.ok !== false ) return onAnswer(data);
      haptics.trigger("error");
      showToast(data.text || fail, true);
      onGiveUp?.();
    });
    // The GM's tab can go away mid-question and the relay drops the pending call
    // without telling anyone, so an answer that never comes must not leave its
    // handler in the map for the life of the page.
    //
    // Expiring used to be silent, on the grounds that "wczytuję…" is still true.
    // It is not: after this the answer can never arrive, and a sheet that says it
    // is loading for the rest of the session is a sentence the GM cannot act on —
    // they are left holding a tablet that looks busy, with the laptop as the only
    // way out. So the asker is told, and turns the line into a retry instead.
    setTimeout(() => {
      // Only when nothing claimed it: takeAnswer and the catch below both delete,
      // and this must not report a give-up on a question that was answered.
      if ( answers.delete(reqId) ) onGiveUp?.();
    }, CALL_SLOW_MS);
  } else if ( report ) {
    // The same bookkeeping a tile tap gets, with no tile to paint: the result
    // handler toasts the GM's verdict, shows the latency, and the dead-man timer
    // says "Brak odpowiedzi od MG" rather than leaving a scene change looking as
    // though it had worked. Without this the answer frame was simply dropped and
    // activating a scene confirmed itself with nothing at all.
    track(reqId, null, false);
  }
  try {
    const res = await fetch("/api/fire", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ reqId, macroId: `${COMMAND_PREFIX}${name}${PARAM_SEP}${JSON.stringify(payload)}` })
    });
    if ( !res.ok ) throw await refusal(res);
    return true;
  } catch ( err ) {
    // The same news as an expiry, thirty-two seconds earlier: this question will
    // never be answered either, so whoever is showing "wczytuję…" has to be told
    // now rather than at the timeout. Guarded on the delete for the same reason
    // the timer is — the request must only give up once.
    if ( answers.delete(reqId) ) onGiveUp?.();
    // Disarm the timers too, or a refused command sits pulsing for five minutes
    // and then reports a timeout for a request the relay never accepted.
    takeCall(reqId);
    haptics.trigger("error");
    // Shared with fire(), so a refused scene and a refused tile say the same thing
    // — and so the caller's own `fail` line still leads for everything else, now
    // with whatever the relay said behind it.
    reportSendFailure(err, fail || "Nie udało się wysłać polecenia");
    return false;
  }
}

/**
 * Does this failure look like the relay refusing the device's role rather than a
 * transport problem?
 *
 * Matched on the body the relay sends with its 403 — `this device is paired as
 * "viewer" and may not use /api/fire` (relay/server.mjs, the role gate) — because
 * fetch does not surface a status through the throw above and the page must not
 * start reading statuses it did not read before. A miss only costs the generic
 * message, never a wrong action.
 * @param {Error} err
 * @returns {boolean}
 */
function refusedByRole(err) {
  return /paired as|may not use/.test(err?.message ?? "");
}

/**
 * Record what this tablet is allowed to do, per the relay.
 * @param {unknown} role
 */
function setRole(role) {
  if ( typeof role !== "string" || !role ) return;
  deviceRole = role;
  panelReadonly.hidden = deviceRole !== "viewer";
  combatReadonly.hidden = deviceRole !== "viewer";
  if ( !panel.hidden ) renderPanel();
  if ( !combatSheet.hidden ) renderCombat();
  // A tablet re-paired as a viewer mid-session must lose the reveal button, and one
  // promoted back must get it. The relay is still what decides — this only stops the
  // GM discovering it by tapping.
  if ( !feedSheet.hidden ) feedReveal.hidden = !canAct();
  // The hidden combatants were fetched under the same permission as the whispers.
  if ( !canAct() && hiddenFoes.size ) {
    hiddenFoes = new Map();
    if ( !combatSheet.hidden ) renderCombat();
  }
  // Losing the button is not losing the text. A demotion is the moment the tablet
  // is handed to the players, and the whispers already on the screen were fetched
  // under a permission this device no longer has, so they go with it.
  if ( !canAct() ) forgetRevealed();
}

/** Whether this device may act at all, as opposed to merely watch. */
function canAct() {
  return deviceRole !== "viewer";
}

/** Ask the relay what this device is; see deviceRole. */
async function refreshRole() {
  if ( !token ) return;
  try {
    const res = await fetch("/api/ping", { cache: "no-store", headers: authHeaders() });
    if ( !res.ok ) return;
    setRole((await res.json())?.role);
  } catch {
    // Unknown role: the panel keeps offering its controls and the relay refuses
    // them if it must. Failing towards "try it and be told" is right here — the
    // opposite would grey out a perfectly good console over one flaky request.
  }
}

/**
 * Star or unstar a macro on the GM's own user.
 *
 * Favourites have to follow the GM between devices, so they cannot live in this
 * tablet's localStorage the way recents do — they go up as a console command and
 * are stored in a flag on the GM's User document, next to the boards. The
 * trade-off accepted: a User is per-world, so a favourite does not follow the GM
 * into a different world — which is right for the macros themselves, since those
 * do not either — and a co-GM logged in as another user keeps their own list.
 * The second trade-off: this needs the GM's tab to be up. It is deliberately not
 * queued like a fire, because a star queued for later would race the state push
 * that is supposed to confirm it and could land after the GM changed it by hand.
 * @param {string} macroId
 * @param {string} name     For the toast only.
 * @param {boolean} on
 */
async function toggleFavorite(macroId, name, on) {
  if ( !gmOnline ) {
    haptics.trigger("error");
    return showToast("MG offline — ulubione zapisuje jego konsola", true);
  }
  haptics.trigger("selection");
  // Deliberately not tracked as an in-flight call: the confirmation that matters
  // is the next state frame, where the star either is or is not on the list. A
  // result toast would say "Dodane do ulubionych" over whatever the GM was reading,
  // for something they can already see happen.
  await sendCommand(CMD_FAV, { id: macroId, on }, {
    report: false,
    fail: `Nie udało się zmienić ulubionych: ${name}`
  });
}

/* ---------- scene + audio panel ---------- */

/*
 * What a GM actually does between macros: change the scene and change the music.
 *
 * Everything the panel shows comes from the GM's snapshot and nothing is
 * remembered here, which is what makes it survive a reload of the GM's tab —
 * "what is playing" is a field on a PlaylistSound in the world database, so the
 * first snapshot after the reload is simply the truth again. The one thing the
 * panel fetches for itself is the track list of a playlist somebody expanded, and
 * that is fetched per device precisely so a world's three hundred sounds never
 * enter the broadcast every tablet receives.
 */

/**
 * Fade lengths offered per playlist, in ms. Four, not a slider: this sets the
 * stored Playlist#fade, which then applies to every later play and stop of that
 * playlist from anywhere — so it is a decision made once, not a thing to tune.
 */
const FADE_OPTIONS = [[0, "bez"], [1000, "1 s"], [3000, "3 s"], [6000, "6 s"], [12000, "12 s"]];

/** The channels whose global volume the panel offers, in the order it shows them. */
const VOLUME_CHANNELS = [["music", "Muzyka"], ["environment", "Otoczenie"]];

/** Playlist whose tracks are open, or "". One at a time — this is a phone-sized sheet. */
let expandedId = "";
/** The listing for expandedId, as the GM last answered it. */
let expandedSounds = [];
/**
 * Whether the listing for expandedId is never coming — the GM's tab went away
 * mid-question, or the send was refused outright. Cleared by every fresh ask; see
 * askSounds, and the give-up note in sendCommand.
 */
let expandedGaveUp = false;

function openPanel() {
  if ( editing || !token ) return;
  panel.hidden = false;
  panelReadonly.hidden = canAct();
  renderPanel();
}

/** The only way the panel closes, so a scene hold can never outlive it. */
function closePanel() {
  // Same reason closePicker() calls it: a hold whose row is about to go away still
  // fires 650 ms later, and it would activate a scene nobody is looking at.
  cancelHolds();
  panel.hidden = true;
  expandedId = "";
  expandedSounds = [];
  expandedGaveUp = false;
  // No panel, no slider under a finger: a drag whose sheet was taken away must not
  // leave the repaint shield up over a panel that opens again later. See `sliding`.
  sliding.clear();
  panelOwed = false;
}

panelBtn.addEventListener("click", () => {
  haptics.trigger("selection");
  openPanel();
});
$("#panelClose").addEventListener("click", closePanel);
panel.addEventListener("click", e => {
  // Tap-outside dismisses, exactly as find mode does: this is opened mid-sentence
  // and exists to be got rid of.
  if ( e.target === panel ) closePanel();
});

/**
 * Sliders with a finger on them right now.
 *
 * The other half of what repaint() solves, for the one interaction that cannot be
 * restored after the fact. A range commits on `change`, which only arrives when the
 * finger lifts; rebuild the panel in between — a `role` frame, an answer to a track
 * listing, any of it — and the element the drag is happening on is detached. The
 * gesture does not end there, it goes nowhere: the thumb stops following the
 * finger and snaps back to the snapshot value, while the change that eventually
 * goes up is wherever it happened to be at the instant of the rebuild. The GM
 * drags to a third, the panel repaints, they carry on to two thirds, let go, and
 * the room gets the third. Focus can be handed back to a field but not to a
 * gesture, so the repaint waits instead — exactly as the board's rebuild waits on
 * a live tile drag.
 */
const sliding = new Set();

/** A panel repaint that arrived mid-drag, owed once the drag ends. */
let panelOwed = false;

/** Run the repaint a drag deferred, if there was one. */
function flushPanel() {
  if ( !panelOwed ) return;
  panelOwed = false;
  if ( !panel.hidden ) renderPanel();
}

function renderPanel() {
  // A finger on a slider is an interaction in progress; see `sliding`. Guarding
  // here rather than at each caller means every route into the panel — the state
  // frame, a role frame, a track listing coming back — is covered by one test.
  if ( sliding.size ) {
    panelOwed = true;
    return;
  }
  const audio = state.audio ?? {};
  const parts = [sectionRow("Sceny")];

  const scenes = state.scenes ?? [];
  if ( scenes.length ) parts.push(...scenes.map(sceneRow));
  else parts.push(noticeRow("Brak scen, którymi możesz sterować"));

  parts.push(sectionRow("Dźwięk"), globalStopRow());
  for ( const [channel, label] of VOLUME_CHANNELS ) {
    if ( !(channel in (audio.volume ?? {})) ) continue;
    parts.push(volumeRow(label, audio.volume[channel], value => sendCommand(CMD_VOL, { ch: channel, v: value })));
  }

  const playlists = audio.playlists ?? [];
  parts.push(sectionRow("Playlisty"));
  if ( playlists.length ) for ( const playlist of playlists ) parts.push(...playlistRows(playlist));
  else parts.push(noticeRow("Brak playlist, którymi możesz sterować"));

  repaint(panelList, parts);
}

/**
 * One scene.
 *
 * Guarded with the same hold a locked tile uses, and not because activating is
 * hard to undo — re-activating the old one is one more tap — but because of who
 * it happens to. Every other control on this console acts on the GM's own screen;
 * this one yanks the canvas out from under every player at the table at once,
 * mid-sentence, and there is no version of that a stray tap in a pocket or a
 * sleeve brushing the sheet should be able to cause. The GM already marks their
 * own dangerous macros this way, so the gesture is one they know, and the cost of
 * being wrong here is higher than for any macro they ever marked.
 * @param {object} sc
 * @returns {HTMLElement}
 */
function sceneRow(sc) {
  const row = document.createElement("div");
  row.className = "row";
  if ( sc.active ) row.classList.add("on");

  const go = document.createElement("button");
  go.type = "button";
  go.className = "go";
  if ( sc.img ) {
    const img = document.createElement("img");
    img.src = sc.img;
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", () => img.remove());
    go.append(img);
  }
  const name = document.createElement("span");
  name.className = "t";
  name.textContent = sc.name;
  go.append(name);

  // Two different facts, and they routinely disagree: the table is looking at the
  // active scene while the GM is off preparing the next one, which is exactly the
  // moment somebody asks "which one are we on?".
  const marks = `${sc.active ? "▶ aktywna" : ""}${sc.active && sc.viewed ? " · " : ""}${sc.viewed ? "👁 podgląd MG" : ""}`;
  if ( marks ) {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = marks;
    go.append(badge);
  }
  row.append(go);

  if ( sc.active || !canAct() ) {
    go.disabled = true;
    return row;
  }
  const bar = document.createElement("span");
  bar.className = "hold";
  row.append(bar);
  attachHold(row, () => {
    closePanel();
    sendCommand(CMD_SCENE, { id: sc.id });
  });
  return row;
}

/**
 * Stop everything.
 *
 * A plain tap, unlike a scene. Silence is the recoverable direction — the worst a
 * stray tap does is stop the music, which is one tap to undo and is anyway what
 * somebody reaching for this button in a hurry wanted.
 * @returns {HTMLElement}
 */
function globalStopRow() {
  const row = document.createElement("div");
  row.className = "row";
  const go = document.createElement("button");
  go.type = "button";
  go.className = "go";
  const name = document.createElement("span");
  name.className = "t";
  name.textContent = "■ Zatrzymaj całą muzykę";
  go.append(name);
  go.disabled = !canAct();
  // No id: the GM's console reads an absent id as "everything you may stop", so
  // this needs to know nothing about what is playing to work.
  go.addEventListener("click", () => sendCommand(CMD_STOP, {}));
  row.append(go);
  return row;
}

/**
 * A labelled 0..1 slider.
 *
 * Committed on `change`, never on `input`: a drag across a tablet fires input on
 * every pixel, and one request per pixel is exactly the kind of thing a console
 * that shares a relay with a live session must not do. The number under the
 * thumb still follows the finger, so it does not feel laggy.
 * @param {string} label
 * @param {number} value
 * @param {(value: number) => void} onCommit
 * @returns {HTMLElement}
 */
function volumeRow(label, value, onCommit) {
  const wrap = document.createElement("div");
  wrap.className = "vol";
  const text = document.createElement("label");
  text.textContent = label;

  const range = document.createElement("input");
  range.type = "range";
  range.min = "0";
  range.max = "1";
  range.step = "0.01";
  range.value = String(Number.isFinite(value) ? value : 0);
  range.disabled = !canAct();

  const out = document.createElement("output");
  const paint = () => { out.textContent = `${Math.round(Number(range.value) * 100)}%`; };
  paint();
  text.htmlFor = range.id ||= `v${Math.random().toString(36).slice(2, 9)}`;

  range.addEventListener("input", paint);
  range.addEventListener("change", () => {
    haptics.trigger("selection");
    onCommit(Number(range.value));
  });

  // While this one is under a finger the panel does not rebuild; see `sliding`.
  const release = () => {
    removeEventListener("pointerup", release);
    removeEventListener("pointercancel", release);
    if ( !sliding.delete(range) ) return;
    // A tick later, not now: `change` is dispatched from this same gesture, and
    // whether it lands before or after pointerup is the engine's business. A
    // timeout is after both either way, so the value that goes up is the one the
    // finger set rather than the one the incoming frame would have painted.
    setTimeout(flushPanel, 0);
  };
  range.addEventListener("pointerdown", () => {
    sliding.add(range);
    // Listened for on the window, not on the range: if this element does go away
    // under the finger anyway, an element-level pointerup never arrives and the
    // panel would stay frozen for the life of the page.
    addEventListener("pointerup", release);
    addEventListener("pointercancel", release);
  });

  wrap.append(text, range, out);
  return wrap;
}

/**
 * One playlist: its row, its volume when something is playing, and its tracks
 * when it is open.
 * @param {object} pl
 * @returns {HTMLElement[]}
 */
function playlistRows(pl) {
  const rows = [];
  const row = document.createElement("div");
  row.className = "row";
  if ( pl.playing ) row.classList.add("on");

  // Foundry's PLAYLIST_MODES.DISABLED (common/constants.mjs:788). Such a playlist
  // is a rack of one-shots: playAll() would write `playing: false` and start
  // nothing, so the row offers the tracks instead of a ▶ that does nothing.
  const soundboard = pl.mode === -1;

  const play = document.createElement("button");
  play.type = "button";
  play.className = "act";
  play.textContent = pl.playing ? "■" : "▶";
  play.classList.toggle("on", !!pl.playing);
  play.title = pl.playing ? "Zatrzymaj" : "Odtwórz";
  play.disabled = !canAct() || (soundboard && !pl.playing) || !pl.count;
  play.addEventListener("click", () => sendCommand(pl.playing ? CMD_STOP : CMD_PLAY, { id: pl.id }));

  const go = document.createElement("button");
  go.type = "button";
  go.className = "go";
  const name = document.createElement("span");
  name.className = "t";
  // What is coming out of the speakers, not just that something is: at a table
  // "which track is this?" is the question, and the playlist's name never answers
  // it. `now` carries only the sounds actually playing — see buildAudio.
  name.textContent = pl.now?.length ? `${pl.name} · ${pl.now.map(s => s.name).join(", ")}` : pl.name;
  go.append(name);
  const sub = document.createElement("span");
  sub.className = "sub";
  sub.textContent = soundboard ? "soundboard" : `${pl.count ?? 0}`;
  go.append(sub);
  // Tapping the name opens the tracks; it is the one gesture on this row that
  // cannot change what anybody hears, so it is the safe default for a big target.
  go.addEventListener("click", () => toggleExpanded(pl.id));

  const fade = document.createElement("select");
  fade.className = "mini";
  fade.title = "Przejście";
  fade.append(...FADE_OPTIONS.map(([ms, text]) => {
    const option = document.createElement("option");
    option.value = String(ms);
    option.textContent = text;
    return option;
  }));
  // An unlisted stored value (set in Foundry's own sheet) must not be silently
  // rewritten by this select simply appearing, so it gets an option of its own.
  const stored = Number(pl.fade ?? 0);
  if ( !FADE_OPTIONS.some(([ms]) => ms === stored) ) {
    const option = document.createElement("option");
    option.value = String(stored);
    option.textContent = `${(stored / 1000).toFixed(1)} s`;
    fade.append(option);
  }
  fade.value = String(stored);
  fade.disabled = !canAct();
  fade.addEventListener("change", () => sendCommand(CMD_FADE, { id: pl.id, ms: Number(fade.value) }));

  row.append(play, go, fade);
  rows.push(row);

  // Only while something is playing, because there is nothing else for it to act
  // on: Foundry stores volume per track (common/documents/playlist-sound.mjs:50),
  // so "this playlist, quieter" can only mean the tracks it has up right now.
  if ( pl.now?.length ) {
    rows.push(volumeRow("Głośność", pl.now[0].volume, value => sendCommand(CMD_VOL, { id: pl.id, v: value })));
  }

  if ( expandedId === pl.id ) rows.push(...trackRows(pl));
  return rows;
}

/**
 * The tracks of the open playlist.
 *
 * `playing` is taken from the live snapshot rather than from the listing, which
 * was true only when it was fetched — so a track that started from the GM's own
 * sidebar lights up here without the list being asked for again.
 * @param {object} pl
 * @returns {HTMLElement[]}
 */
function trackRows(pl) {
  if ( !expandedSounds.length ) {
    return [expandedGaveUp
      ? retryRow("Nie doczekano się listy utworów", () => askSounds(pl.id))
      : noticeRow("Wczytuję utwory…")];
  }
  const nowIds = new Set((pl.now ?? []).map(s => s.id));
  return expandedSounds.map(sound => {
    const row = document.createElement("div");
    row.className = "row track";
    const playing = nowIds.has(sound.id);
    if ( playing ) row.classList.add("on");

    const act = document.createElement("button");
    act.type = "button";
    act.className = "act";
    act.textContent = playing ? "■" : "▶";
    act.classList.toggle("on", playing);
    act.disabled = !canAct();
    // Stopping one track of a playlist is Playlist#stopAll's job only when it is
    // the last one; the GM's console works that out, so this says which track it
    // means either way.
    act.addEventListener("click", () => sendCommand(playing ? CMD_STOP : CMD_PLAY, { id: pl.id, sound: sound.id }));

    const label = document.createElement("span");
    label.className = "t";
    label.style.flex = "1";
    label.textContent = sound.name;

    row.append(act, label);
    if ( sound.repeat ) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = "↻";
      row.append(badge);
    }
    return row;
  });
}

/**
 * Open or close a playlist's track list, fetching it from the GM the first time.
 *
 * The fetch is the whole reason the broadcast state can stay small: the answer
 * comes back on the result channel to this device alone (relay/server.mjs routes
 * a result by the waiting device's token), so a world with hundreds of sounds
 * costs every *other* tablet nothing at all.
 * @param {string} id
 */
async function toggleExpanded(id) {
  haptics.trigger("selection");
  if ( expandedId === id ) {
    expandedId = "";
    expandedSounds = [];
    expandedGaveUp = false;
    return renderPanel();
  }
  expandedId = id;
  await askSounds(id);
}

/**
 * Ask for one playlist's tracks, and be ready to be asked again.
 *
 * Split out of toggleExpanded so the retry row has something to call: calling the
 * toggle again with the same id would *close* the playlist, which is the opposite
 * of what "ponów" means.
 * @param {string} id
 */
async function askSounds(id) {
  expandedSounds = [];
  expandedGaveUp = false;
  renderPanel();                         // shows "wczytuję" while the answer is out
  const asked = id;
  await sendCommand(CMD_SOUNDS, { id }, {
    onAnswer: data => {
      // The GM answers a question that may already be stale — the user can close
      // one playlist and open another inside a round trip — so the answer is only
      // taken when it is still the one being looked at.
      if ( (expandedId !== asked) || (data?.id !== asked) ) return;
      expandedSounds = Array.isArray(data.sounds) ? data.sounds : [];
      if ( !panel.hidden ) renderPanel();
    },
    onGiveUp: () => {
      // Same staleness test, for the same reason: a listing that gave up for a
      // playlist nobody is looking at must not put a retry under the one they are.
      if ( expandedId !== asked ) return;
      expandedGaveUp = true;
      if ( !panel.hidden ) renderPanel();
    },
    fail: "Nie udało się pobrać listy utworów"
  });
}

/* ---------- combat ---------- */

/*
 * The encounter, run from the table.
 *
 * Everything on this sheet is the GM's snapshot and nothing is remembered here —
 * the same rule the audio panel follows, and for the same payoff: whose turn it
 * is, the round number and every hit point are fields on Combat, Combatant and
 * Actor documents in the world, so a turn taken on the GM's laptop shows up here
 * without being told, and the whole sheet comes back correct after the GM's tab
 * reloads. The two things this device keeps are which combatant it has open and
 * what number is typed in the damage box, because neither is anybody else's
 * business.
 *
 * What is *not* here: any notion of which fields a system keeps its hit points in.
 * The GM's console works that out from the token's own bars and publishes a number
 * and a maximum, or publishes nothing at all — so a system this console has never
 * heard of shows a name and an initiative and no invented figures.
 */

/** Which encounter the sheet is currently showing, so a new one resets it. */
let combatShown = "";
/** Combatant whose damage and conditions are open, or "". One at a time. */
let openFoe = "";
/** The condition catalogue, as the GM last answered it — see CMD_CONDS. */
let conditionList = [];
/**
 * Whether that catalogue is never coming for the open combatant. The panel's
 * `expandedGaveUp` for the same reason and with the same lifetime — see askConds.
 */
let condsGaveUp = false;
/**
 * Hidden combatants in full, by id, as the GM last answered CMD_COMBAT. Fetched only
 * by a device that may act and only while the sheet is open; dropped on close, on a
 * demotion to viewer and on a revoke (closeSheets), like the revealed feed.
 */
let hiddenFoes = new Map();
/** A CMD_COMBAT question is out; and whether a frame arrived meanwhile and it must be asked again. */
let hiddenAsking = false, hiddenAgain = false;

/** Is this row the broadcast's stub for a hidden combatant (no name, no numbers)? */
function isHiddenStub(foe) {
  return !!foe?.hidden && (foe.name === undefined);
}

/**
 * Fill in the hidden combatants the broadcast stubbed, on the GM's own device.
 * Asked on open and again on every frame that still carries a stub, one question at
 * a time, so a hidden row's hit points follow the fight like every other row.
 */
function askHidden() {
  const combat = state.combat;
  if ( combatSheet.hidden || !canAct() || !gmOnline || !combat ) return;
  if ( !(combat.turns ?? []).some(isHiddenStub) ) {
    hiddenFoes = new Map();
    return;
  }
  if ( hiddenAsking ) {
    hiddenAgain = true;
    return;
  }
  hiddenAsking = true;
  hiddenAgain = false;
  sendCommand(CMD_COMBAT, {}, {
    onAnswer: data => {
      hiddenAsking = false;
      if ( combatSheet.hidden || !canAct() ) return;
      if ( data?.combat && (data.combat.id === state.combat?.id) ) {
        hiddenFoes = new Map((data.combat.turns ?? [])
          .filter(foe => foe?.id && foe.hidden && !isHiddenStub(foe))
          .map(foe => [foe.id, foe]));
        renderCombat();
      }
      if ( hiddenAgain ) askHidden();
    },
    onGiveUp: () => {
      hiddenAsking = false;
      hiddenAgain = false;
    },
    fail: "Nie udało się pobrać ukrytych uczestników"
  });
}

/**
 * The amount the damage and healing buttons apply, as typed.
 *
 * Kept out here rather than read off the field at tap time, because the sheet is
 * rebuilt on every snapshot and a fight produces snapshots constantly: the field
 * is recreated after each one, and a number that survived only in the DOM would be
 * wiped by somebody else's turn.
 */
let hpAmount = "";

function openCombat() {
  if ( editing || !token || !state.combat ) return;
  combatSheet.hidden = false;
  combatReadonly.hidden = canAct();
  renderCombat();
  askHidden();
}

/** The only way the sheet closes, so a hold on "zakończ" can never outlive it. */
function closeCombat() {
  // Same reason closePanel() calls it: a hold whose row is about to go away still
  // fires 650 ms later, and it would end an encounter nobody is looking at.
  cancelHolds();
  combatSheet.hidden = true;
  openFoe = "";
  conditionList = [];
  condsGaveUp = false;
  hiddenFoes = new Map();
  hiddenAgain = false;
}

/**
 * Follow the snapshot: show the button while there is an encounter, take it away
 * when there is not, and keep an open sheet in step.
 *
 * The close matters as much as the open. When the fight ends — from here, from the
 * GM's laptop, from a macro — the sheet is showing turn buttons for a document
 * that no longer exists, and every one of them would be refused. Closing it says
 * so once instead of letting the GM find out by tapping.
 */
function syncCombat() {
  const live = !!state.combat;
  combatBtn.hidden = editing || !live || !token;
  combatBtn.classList.toggle("on", live && !combatSheet.hidden);
  if ( !live ) {
    if ( !combatSheet.hidden ) closeCombat();
    return;
  }
  if ( !combatSheet.hidden ) {
    renderCombat();
    askHidden();
  }
}

combatBtn.addEventListener("click", () => {
  haptics.trigger("selection");
  openCombat();
});
$("#combatClose").addEventListener("click", closeCombat);
combatSheet.addEventListener("click", e => {
  // Tap-outside dismisses, exactly as the other two sheets do.
  if ( e.target === combatSheet ) closeCombat();
});

function renderCombat() {
  const combat = state.combat;
  if ( !combat ) return;
  // A different encounter is a different sheet: an expanded combatant and a
  // fetched condition list belong to the fight they came from.
  if ( combat.id !== combatShown ) {
    combatShown = combat.id;
    openFoe = "";
    conditionList = [];
    condsGaveUp = false;
    hiddenFoes = new Map();
  }
  combatTitle.textContent = combat.name || "Walka";

  // A stub is filled in from the GM's answer (askHidden); whose turn it is still
  // comes from the live frame, which is newer than the answer.
  const turns = (combat.turns ?? []).map(foe => {
    const full = isHiddenStub(foe) ? hiddenFoes.get(foe.id) : null;
    if ( !full ) return foe;
    const { active, ...rest } = full;
    return foe.active ? { ...rest, active: true } : rest;
  });
  const view = { ...combat, turns };
  const parts = [turnRow(view)];
  if ( turns.length ) for ( const foe of turns ) parts.push(...combatantRows(view, foe));
  else parts.push(noticeRow("Nikt jeszcze nie jest w starciu"));
  parts.push(endRow(combat));
  repaint(combatList, parts);
}

/**
 * A small square button in a row, the same one the audio panel's ▶ and ■ are.
 * @param {string} label
 * @param {string} title
 * @param {() => void} onClick
 * @returns {HTMLButtonElement}
 */
function actButton(label, title, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "act";
  button.textContent = label;
  button.title = title;
  button.addEventListener("click", onClick);
  return button;
}

/**
 * Where the fight stands, and the two buttons that move it.
 *
 * Both are plain taps. The recoverable-direction argument that makes the global
 * stop a plain tap applies here twice over: the undo for "next" is "previous",
 * the undo for "previous" is "next", both are one tap, and they sit next to each
 * other on this row. A hold on a control used six times a round would be a guard
 * the GM learns to fight rather than one that protects them.
 * @param {object} combat
 * @returns {HTMLElement}
 */
function turnRow(combat) {
  const row = document.createElement("div");
  row.className = "row on";

  const back = actButton("◀", "Poprzednia tura", () => sendCommand(CMD_TURN, { id: combat.id, d: -1 }));
  // Nothing to step back to before round 1, and the GM's console says exactly
  // that rather than writing anything — so the button says it first.
  back.disabled = !canAct() || !combat.started;

  const info = document.createElement("span");
  info.className = "t";
  info.style.flex = "1";
  const up = (combat.turns ?? []).find(foe => foe.active);
  info.textContent = combat.started
    ? `Runda ${combat.round} · ${up ? (up.name ?? "ukryty uczestnik") : "niczyja tura"}`
    : "Walka jeszcze się nie zaczęła";

  // "Start" and "next" are the same tap on the GM's side — a tracker on round 0
  // has no next turn, it has a beginning — so they are the same button here too,
  // named for what it will actually do.
  const forward = actButton(combat.started ? "▶" : "▶ start",
    combat.started ? "Następna tura" : "Rozpocznij walkę",
    () => sendCommand(CMD_TURN, { id: combat.id, d: 1 }));
  forward.disabled = !canAct();

  row.append(back, info, forward);
  return row;
}

/**
 * End the encounter — the one control on this sheet that is held rather than
 * tapped.
 *
 * Not because it is dramatic, but because nothing puts it back. A wrong turn is
 * one tap the other way and a wrong number is the same number applied the other
 * way; ending the fight deletes the tracker, and the initiative order, and every
 * combatant's place in it, and the table rolls again. Foundry itself refuses to do
 * this without a confirmation — Combat#endCombat is a dialog — and that dialog
 * opens on the GM's laptop, which is the screen this tablet exists to avoid. So the
 * question gets asked here instead, with the gesture the GM already uses on their
 * own dangerous macros.
 * @param {object} combat
 * @returns {HTMLElement}
 */
function endRow(combat) {
  const row = document.createElement("div");
  // The only irreversible control on the console's busiest sheet, and it was set in
  // the same body white as a combatant's name. See .ctrl .row.danger — the hold bar
  // stays accent, because that gesture means the same thing everywhere.
  row.className = "row danger";
  const go = document.createElement("button");
  go.type = "button";
  go.className = "go";
  const label = document.createElement("span");
  label.className = "t";
  label.textContent = "✕ Zakończ starcie (przytrzymaj)";
  go.append(label);
  row.append(go);
  if ( !canAct() ) {
    go.disabled = true;
    return row;
  }
  const bar = document.createElement("span");
  bar.className = "hold";
  row.append(bar);
  attachHold(row, () => {
    // Closed first: the encounter is about to stop existing, and a sheet left up
    // over a deleted document is a sheet of buttons that can only be refused.
    closeCombat();
    sendCommand(CMD_ENDCOMBAT, { id: combat.id });
  });
  return row;
}

/**
 * One combatant, plus its controls when it is the open one.
 * @param {object} combat
 * @param {object} foe
 * @returns {HTMLElement[]}
 */
function combatantRows(combat, foe) {
  const rows = [];
  const row = document.createElement("div");
  row.className = "row";
  if ( foe.active ) row.classList.add("on");
  // Down or hidden: still listed, because the GM is still running them, but not
  // competing for attention with the row whose turn it is.
  if ( foe.defeated || foe.hidden ) row.classList.add("dim");

  const init = document.createElement("span");
  init.className = "num";
  init.textContent = Number.isFinite(foe.init) ? String(foe.init) : "–";
  init.title = "Inicjatywa";

  const go = document.createElement("button");
  go.type = "button";
  go.className = "go";
  if ( foe.img ) {
    const img = document.createElement("img");
    img.src = foe.img;
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", () => img.remove());
    go.append(img);
  }
  const name = document.createElement("span");
  name.className = "t";
  // A hidden combatant's stub carries no name: the broadcast keeps it from a viewer.
  name.textContent = isHiddenStub(foe) ? "Ukryty uczestnik" : foe.name;
  go.append(name);

  const marks = `${foe.active ? "▶" : ""}${foe.defeated ? "💀" : ""}${foe.hidden ? "👁" : ""}`;
  if ( marks ) {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = marks;
    go.append(badge);
  }
  // Tapping the name opens the controls; like the playlist row, it is the one
  // gesture here that cannot change anything.
  // A stub has nothing to open: no numbers, no conditions, nothing to change.
  if ( isHiddenStub(foe) ) go.disabled = true;
  else go.addEventListener("click", () => toggleFoe(combat, foe));

  row.append(init, go);

  // Present only when the GM's console could actually read it. A system that keeps
  // its hit points somewhere Foundry's bars do not reach publishes no `hp` at all,
  // and this row then shows a name and an initiative — which is the truth, where a
  // "0/0" would be a lie the GM might act on.
  if ( foe.hp ) {
    const hp = document.createElement("span");
    hp.className = "hp";
    const { value, max } = foe.hp;
    hp.textContent = (max === undefined) ? String(value) : `${value}/${max}`;
    if ( value <= 0 ) hp.classList.add("out");
    else if ( max > 0 && ((value / max) <= 0.34) ) hp.classList.add("low");
    row.append(hp);
  }
  rows.push(row);

  // Conditions are shown on the row itself, not only inside the open controls: at
  // a table "is he still prone?" is asked about somebody nobody has expanded. The
  // ones that could be *added* only appear on the open combatant.
  if ( foe.cond?.length || (openFoe === foe.id) ) rows.push(conditionChips(combat, foe));
  if ( openFoe === foe.id ) rows.push(...foeControls(combat, foe));
  return rows;
}

/**
 * The conditions on one combatant, as chips.
 *
 * Which chips exist comes from the live snapshot; which of them are *on* does too.
 * The fetched catalogue only ever adds the ones that could be put on — the same
 * split the track list uses, where the listing says what exists and the broadcast
 * says what is playing.
 * @param {object} combat
 * @param {object} foe
 * @returns {HTMLElement}
 */
function conditionChips(combat, foe) {
  const wrap = document.createElement("div");
  wrap.className = "chips";
  const on = new Set((foe.cond ?? []).map(c => c.id));

  const shown = [...(foe.cond ?? [])];
  // Only when this combatant is the open one: the whole catalogue under every row
  // would bury the turn order under thirty greyed-out chips.
  if ( openFoe === foe.id ) {
    for ( const cond of conditionList ) {
      if ( !on.has(cond.id) ) shown.push(cond);
    }
  }

  for ( const cond of shown ) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.textContent = cond.name;
    const active = on.has(cond.id);
    chip.classList.toggle("on", active);
    chip.disabled = !canAct();
    // No optimistic paint: unlike a star, this is confirmed by the next snapshot
    // within a heartbeat, and a chip that lit up and then went out again would
    // read as a failure even when nothing failed.
    chip.addEventListener("click", () => {
      haptics.trigger("selection");
      sendCommand(CMD_COND, { id: combat.id, who: foe.id, status: cond.id, on: !active }, {
        fail: `Nie udało się zmienić stanu: ${cond.name}`
      });
    });
    wrap.append(chip);
  }

  // The catalogue is a round trip away, and an open combatant with no conditions
  // yet would otherwise show an empty strip that looks like a broken sheet.
  if ( (openFoe === foe.id) && !conditionList.length ) {
    const waiting = document.createElement("button");
    waiting.type = "button";
    // Once the question has been given up on, the chip stops being a label and
    // becomes the way out: mid-fight nobody is going to work out that a catalogue
    // which stopped loading can be re-fetched by closing the combatant and opening
    // it again. Same chip, same place, so there is nothing new to find — but it
    // stops wearing the muting of an inactive condition once it is the only live
    // control in the strip. See .ctrl .chip.retry.
    waiting.className = condsGaveUp ? "chip retry" : "chip";
    waiting.textContent = condsGaveUp ? "↻ ponów stany" : "wczytuję stany…";
    waiting.disabled = condsGaveUp ? !canAct() : true;
    if ( condsGaveUp ) {
      waiting.addEventListener("click", () => {
        haptics.trigger("selection");
        askConds(combat, foe);
      });
    }
    wrap.append(waiting);
  }
  return wrap;
}

/**
 * Damage and healing for the open combatant.
 *
 * The amount is the guard. Neither button does anything until a number is in the
 * field, which is a thing a pocket cannot type — so these stay plain taps, and the
 * one deliberate hold on this sheet is spent where it buys something a tap back
 * cannot: ending the encounter.
 * @param {object} combat
 * @param {object} foe
 * @returns {HTMLElement[]}
 */
function foeControls(combat, foe) {
  const rows = [];
  const row = document.createElement("div");
  row.className = "row track";

  if ( !foe.hp?.edit ) {
    const note = document.createElement("span");
    note.className = "sub";
    note.style.flex = "1";
    // Two different nothings, and the GM should be able to tell them apart: the
    // system does not expose the number at all, or it exposes one this console
    // will not write — a bar with no maximum, which Foundry would clamp to zero.
    note.textContent = foe.hp
      ? "Tych punktów nie da się zmienić z tabletu"
      : "Ten system nie pokazuje tu punktów życia";
    row.append(note);
    rows.push(row);
    return rows;
  }

  const amount = document.createElement("input");
  amount.className = "amount";
  amount.type = "number";
  amount.inputMode = "numeric";
  amount.min = "0";
  amount.placeholder = "ile";
  amount.value = hpAmount;
  // The one control on any sheet that is typed into, and the sheet under it is
  // rebuilt on every turn of the fight. See repaint(): this names it across the
  // rebuild, so the field the GM is in is the field they are still in afterwards.
  amount.dataset.keep = "hp";
  amount.disabled = !canAct();
  amount.addEventListener("input", () => {
    hpAmount = amount.value;
    amount.classList.remove("bad");
  });

  const hurt = actButton("− Obrażenia", "Odejmij", () => applyHp(combat, foe, -1, amount));
  hurt.classList.add("wide");
  hurt.disabled = !canAct();
  const heal = actButton("+ Leczenie", "Dodaj", () => applyHp(combat, foe, 1, amount));
  heal.classList.add("wide");
  heal.disabled = !canAct();

  row.append(amount, hurt, heal);
  rows.push(row);
  return rows;
}

/**
 * Send one damage or healing step.
 *
 * The sign is the button's, never the field's: a GM who types -5 into "obrażenia"
 * means five damage, not five healing, and a console that quietly healed them
 * would be the worst kind of wrong. So the magnitude is taken and the direction is
 * the one that was tapped.
 * @param {object} combat
 * @param {object} foe
 * @param {number} sign
 * @param {HTMLInputElement} field
 */
function applyHp(combat, foe, sign, field) {
  const asked = Math.abs(Number(field.value));
  if ( !field.value.trim() || !Number.isFinite(asked) || (asked === 0) ) {
    field.classList.add("bad");
    field.focus();
    haptics.trigger("error");
    return showToast("Podaj ile", true);
  }
  field.classList.remove("bad");
  sendCommand(CMD_HP, { id: combat.id, who: foe.id, d: sign * asked }, {
    fail: `Nie udało się zmienić punktów: ${foe.name}`
  });
}

/**
 * Open or close a combatant's controls, fetching the condition catalogue from the
 * GM the first time.
 *
 * That fetch is why the broadcast can stay small: a world's status effects are a
 * few dozen entries that change essentially never, only the device that opened a
 * combatant wants them, and this slice is republished on every single turn. What
 * every tablet does get is the handful of conditions actually on each row.
 * @param {object} combat
 * @param {object} foe
 */
async function toggleFoe(combat, foe) {
  haptics.trigger("selection");
  if ( openFoe === foe.id ) {
    openFoe = "";
    conditionList = [];
    condsGaveUp = false;
    return renderCombat();
  }
  openFoe = foe.id;
  await askConds(combat, foe);
}

/**
 * Ask for the condition catalogue, and be ready to be asked again.
 *
 * Split out of toggleFoe for the reason askSounds is split out of toggleExpanded:
 * the retry chip has to re-ask, and calling the toggle would close the combatant
 * instead.
 * @param {object} combat
 * @param {object} foe
 */
async function askConds(combat, foe) {
  conditionList = [];
  condsGaveUp = false;
  renderCombat();                          // shows "wczytuję" while the answer is out
  const asked = foe.id;
  await sendCommand(CMD_CONDS, { id: combat.id, who: foe.id }, {
    onAnswer: data => {
      // The answer may already be stale — a combatant can be closed and another
      // opened inside a round trip — so it is taken only while it is still the one
      // being looked at.
      if ( (openFoe !== asked) || (data?.who !== asked) ) return;
      conditionList = Array.isArray(data.conds) ? data.conds : [];
      if ( !combatSheet.hidden ) renderCombat();
    },
    onGiveUp: () => {
      // Same staleness test as the answer: a catalogue that gave up for a combatant
      // the GM has since closed says nothing about the one now open.
      if ( openFoe !== asked ) return;
      condsGaveUp = true;
      if ( !combatSheet.hidden ) renderCombat();
    },
    fail: "Nie udało się pobrać listy stanów"
  });
}

/* ---------- chat + roll feed ---------- */

/*
 * What the table just did.
 *
 * The console has always been a remote: it sends, and one line comes back. This is
 * the half that makes it a second screen — the GM stops looking over at the laptop
 * to find out what the dice did.
 *
 * Nothing on this sheet is markup. Chat content is arbitrary HTML written by players
 * and modules, and it is the reason this page has no innerHTML anywhere: the GM's
 * console strips every message to text through an inert DOMParser before it is
 * published (plainText in scripts/gm-console.mjs), and every field below is written
 * with textContent, exactly as a macro name or a scene name is. A roll arrives as
 * numbers — a total, a formula and each die's result — so the one part worth showing
 * with structure is the one part that cannot be markup in the first place.
 *
 * Whispers and blind rolls are not here at all. They never reach this device in the
 * broadcast: the GM's console publishes a stub with a time and nothing else, because
 * that broadcast goes to every paired tablet at once, including one lying face-up in
 * front of the players. Tapping "pokaż ukryte" asks for the real ones over the fire
 * channel, which the relay refuses outright for a viewer-paired device. This page
 * decides none of that — it only offers the button, and hides it on a device it
 * already knows would be refused.
 */

/** Whether this device has asked for, and been given, the private messages. */
let feedRevealed = false;
/** The revealed feed, as the GM last answered it — see CMD_FEED. */
let revealed = [];
/**
 * Ids of the messages this device has already been shown, so the header badge can
 * count what arrived while the sheet was shut.
 *
 * Ids and not a count: the feed is a *window* on the GM's chat log, so a message
 * being edited, deleted or scrolling off the end all change its length without a
 * single new thing having been said.
 */
let feedSeen = new Set();
/** Whether a feed has ever arrived on this page — see syncFeed. */
let feedPrimed = false;

/**
 * How a time is printed on a row: hours and minutes, in the tablet's own locale.
 *
 * Never a date. Everything here happened in the last few minutes of a session that
 * is going on right now, so a date would be the same nine characters on every row.
 * @param {number} at
 * @returns {string}
 */
function feedClock(at) {
  if ( !Number.isFinite(at) || (at <= 0) ) return "";
  try {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

/** The feed as the GM last sent it, newest first — the order a glance reads. */
function feedEntries() {
  const feed = Array.isArray(state.feed) ? state.feed : [];
  return [...feed].reverse();
}

/**
 * Follow the snapshot, exactly as syncCombat does: show the button once a GM has
 * sent a feed at all, keep an open sheet in step, and count what has arrived since
 * the sheet was last looked at.
 */
function syncFeed() {
  const live = Array.isArray(state.feed);
  feedBtn.hidden = editing || !live || !token;
  feedBtn.classList.toggle("on", live && !feedSheet.hidden);
  if ( !live ) {
    if ( !feedSheet.hidden ) closeFeed();
    return;
  }
  // The first feed this tablet ever sees is history, not news. Without this the
  // badge opens at "30" on a console that has simply been running a while, which is
  // a notification about nothing and teaches the GM to ignore the one place the
  // console tries to get their attention.
  if ( !feedPrimed ) {
    feedPrimed = true;
    markFeedSeen();
  }
  if ( !feedSheet.hidden ) {
    markFeedSeen();
    renderFeed();
  }
  paintFeedBadge();
}

/** Everything currently in the feed counts as read. */
function markFeedSeen() {
  // Rebuilt rather than added to: an id that has scrolled off the GM's end can
  // never come back, so keeping it would grow this set for the life of the page.
  feedSeen = new Set(feedEntries().map(entry => entry?.id).filter(Boolean));
}

/** The unread count on the header button. */
function paintFeedBadge() {
  const unread = feedEntries().filter(entry => entry?.id && !feedSeen.has(entry.id)).length;
  feedNew.hidden = !unread;
  // Capped, because the badge is a "look over here" and not a statistic, and three
  // digits would not fit inside a 38px button.
  feedNew.textContent = unread > 99 ? "99+" : String(unread);
}

function openFeed() {
  if ( editing || !token || !Array.isArray(state.feed) ) return;
  feedSheet.hidden = false;
  // The private half is fetched per device and is not remembered across an open:
  // the sheet coming up should not silently be showing whispers because somebody
  // revealed them ten minutes ago and put the tablet down.
  feedRevealed = false;
  feedReveal.hidden = !canAct();
  feedReveal.textContent = "🔒 Pokaż ukryte";
  markFeedSeen();
  paintFeedBadge();
  renderFeed();
}

function closeFeed() {
  feedSheet.hidden = true;
  forgetRevealed();
  feedBtn.classList.remove("on");
}

/**
 * Drop the GM-only text this device fetched for itself, and take it off the screen.
 *
 * The whispers are the one thing on this page that nothing else can invalidate:
 * every other panel is a view of the GM's snapshot, so the next frame corrects it,
 * but the revealed feed was fetched per device and lives only in this page's
 * memory. Nothing the relay sends removes it.
 *
 * So there is one function for it, and everything that means "this device may no
 * longer see GM content" calls it: the sheet being closed (whispers were fetched
 * for one look at one sheet — leaving them in memory means the next person to pick
 * the tablet up is one tap from content nobody re-authorised), the relay demoting
 * this device to `viewer` mid-session, and the pairing being revoked outright,
 * which reaches this through closeSheets().
 *
 * A no-op when nothing was ever revealed, so the repaint only happens where there
 * is something to repaint.
 */
function forgetRevealed() {
  if ( !feedRevealed && !revealed.length ) return;
  feedRevealed = false;
  revealed = [];
  feedReveal.textContent = "🔒 Pokaż ukryte";
  // The rows themselves still say the whispers out loud, and a repaint is the only
  // thing that puts the withheld stubs back where they were. Unconditional, not
  // `if ( !feedSheet.hidden )`: a closed sheet is hidden, not emptied, so skipping
  // this leaves the text sitting in the document of a device that was just handed
  // to somebody else — one `hidden = false` away from being on screen again.
  renderFeed();
}

feedBtn.addEventListener("click", () => {
  haptics.trigger("selection");
  if ( feedSheet.hidden ) openFeed();
  else closeFeed();
});
$("#feedClose").addEventListener("click", closeFeed);
feedSheet.addEventListener("click", e => {
  // Tap-outside dismisses, exactly as the other three sheets do.
  if ( e.target === feedSheet ) closeFeed();
});

/**
 * Ask the GM's console for the messages the broadcast withheld.
 *
 * One shot, not a mode: the answer is a snapshot of the log at the moment it was
 * asked for, and the next state frame replaces the public rows around it. Asking
 * again is one tap, which is the right cost for putting whispers on a screen.
 */
feedReveal.addEventListener("click", async () => {
  haptics.trigger("selection");
  await sendCommand(CMD_FEED, {}, {
    onAnswer: data => {
      if ( feedSheet.hidden ) return;         // put down inside the round trip
      revealed = Array.isArray(data?.feed) ? data.feed : [];
      feedRevealed = true;
      feedReveal.textContent = "🔓 Odświeź ukryte";
      markFeedSeen();
      renderFeed();
    },
    fail: "Nie udało się pobrać ukrytych wiadomości"
  });
});

function renderFeed() {
  // The revealed list is merged by id rather than shown instead of the broadcast:
  // the answer is older than the frames that have arrived since, so a public row is
  // taken from the live snapshot and only a stub is filled in from the answer.
  const secrets = new Map(feedRevealed ? revealed.filter(e => e?.id).map(e => [e.id, e]) : []);
  const entries = feedEntries().map(entry => (entry?.secret ? (secrets.get(entry.id) ?? entry) : entry));
  repaint(feedList, entries.length
    ? entries.map(messageRow)
    : [noticeRow("Nic jeszcze nie padło")]);
}

/**
 * One message.
 *
 * Every string here comes from the GM's console already stripped to text, and every
 * one of them is written with textContent — a name reading `<img src=x onerror=…>`
 * ends up as those characters on the screen and nothing else. There is deliberately
 * no image on a feed row either: a message carries no path this page could resolve,
 * so there is nothing to fetch and nothing to get wrong.
 * @param {object} entry
 * @returns {HTMLElement}
 */
function messageRow(entry) {
  const row = document.createElement("div");
  row.className = "msg";

  const head = document.createElement("div");
  head.className = "msg__head";
  const who = document.createElement("span");
  who.className = "msg__who";

  // A stub: the GM's console said something private happened and told this device
  // nothing else. The row exists so the feed does not silently skip a beat.
  //
  // Keyed on `who` being absent rather than empty, because a full entry always
  // carries the key even when the speaker has no name, and a nameless whisper must
  // not be mistaken for one that was withheld.
  const hidden = !!entry?.secret && (entry.who === undefined);
  if ( entry?.secret ) row.classList.add("secret");
  if ( hidden ) row.classList.add("hidden");

  who.textContent = hidden ? "🔒 Ukryte" : (entry?.who || "—");
  head.append(who);

  const at = feedClock(Number(entry?.at));
  if ( at ) {
    const time = document.createElement("span");
    time.className = "msg__at";
    time.textContent = at;
    head.append(time);
  }
  row.append(head);

  if ( hidden ) {
    const note = document.createElement("div");
    note.className = "msg__text";
    note.textContent = "szept albo rzut w ciemno";
    row.append(note);
    return row;
  }

  // The roll's own label first: on a dice message that is "Atak mieczem", while the
  // content is Foundry's rendered tooltip and says far less.
  if ( entry?.flavor ) {
    const flavor = document.createElement("div");
    flavor.className = "msg__flavor";
    flavor.textContent = entry.flavor;
    row.append(flavor);
  }
  for ( const roll of entry?.rolls ?? [] ) row.append(rollLine(roll));
  // Shown whenever there is one. A roll message's content is Foundry's own dice
  // template and would repeat the numbers above it, so the GM's console does not
  // send it at all in that case (isRollRendering) — which means a `text` that did
  // arrive alongside a roll is a sentence somebody meant, not a tooltip.
  if ( entry?.text ) {
    const text = document.createElement("div");
    text.className = "msg__text";
    text.textContent = entry.text;
    row.append(text);
  }
  return row;
}

/**
 * One roll: the total, what was rolled, and how each die landed.
 * @param {object} roll
 * @returns {HTMLElement}
 */
function rollLine(roll) {
  const line = document.createElement("div");
  line.className = "roll";

  if ( Number.isFinite(Number(roll?.total)) ) {
    const total = document.createElement("span");
    total.className = "roll__total";
    total.textContent = String(Number(roll.total));
    line.append(total);
  }
  if ( roll?.formula ) {
    const formula = document.createElement("span");
    formula.className = "roll__formula";
    formula.textContent = roll.formula;
    line.append(formula);
  }

  const dice = roll?.dice ?? [];
  if ( !dice.length ) return line;
  const bag = document.createElement("span");
  bag.className = "roll__dice";
  for ( const term of dice ) {
    for ( const value of term?.kept ?? [] ) bag.append(dieChip(term.die, value, false));
    // Struck through, and after the kept ones: a die Foundry dropped is context for
    // the total, not part of it.
    for ( const value of term?.drop ?? [] ) bag.append(dieChip(term.die, value, true));
  }
  if ( bag.childElementCount ) line.append(bag);
  return line;
}

/**
 * One die as it landed.
 * @param {string} die     Its denomination, e.g. "d20". Text only, never a class.
 * @param {unknown} value
 * @param {boolean} dropped
 * @returns {HTMLElement}
 */
function dieChip(die, value, dropped) {
  const chip = document.createElement("span");
  chip.className = dropped ? "die drop" : "die";
  const number = Number(value);
  chip.textContent = Number.isFinite(number) ? String(number) : "?";
  // The denomination is the GM's string and goes in the tooltip rather than into any
  // class name — a title is inert, a class is a selector.
  if ( die ) chip.title = String(die);
  return chip;
}

/* ---------- tile parameters ---------- */

/*
 * A tile may declare a short list of values to ask for, which the GM's console
 * hands to Macro#execute() as a scope — so the macro body sees each one as a
 * plain variable of that name. One "zadaj obrażenia" tile then replaces the four
 * that only differed by a number.
 *
 * Two sheets, both on the picker's modal tier: the prompt, shown when a
 * parameterised tile is fired, and the editor, reached from the ⚙ tool in edit
 * mode. Nothing below decides what may run — every declaration is re-sanitised
 * and every value re-validated by the GM against its own stored board.
 */

/**
 * Is this a name the macro can receive as a variable? Mirrors isParamKey() in
 * scripts/boards.mjs, which is the one that counts.
 * @param {unknown} key
 * @returns {boolean}
 */
function paramKeyOk(key) {
  if ( (typeof key !== "string") || !key || (key.length > MAX_PARAM_KEY) ) return false;
  return PARAM_KEY_RE.test(key) && !PARAM_RESERVED.has(key);
}

/** Is this editor row finished enough to be worth sending? */
function paramRowOk(param) {
  if ( !paramKeyOk(param?.key) ) return false;
  return (param.type !== "choice") || !!(param.choices ?? []).filter(Boolean).length;
}

/**
 * The subset of a declaration that is complete, bounded and unambiguous.
 * @param {unknown} params
 * @returns {object[]}
 */
function usableParams(params) {
  if ( !Array.isArray(params) ) return [];
  const out = [];
  const seen = new Set();
  for ( const p of params ) {
    if ( out.length >= MAX_PARAMS ) break;
    // A repeated name would be a repeated function parameter on the GM's side, so
    // the first one keeps it — the same rule boards.mjs applies.
    if ( !paramKeyOk(p?.key) || seen.has(p.key) ) continue;
    const type = PARAM_TYPES.some(([value]) => value === p.type) ? p.type : "text";
    const clean = { key: p.key, label: String(p.label || p.key).slice(0, 40), type };

    if ( type === "choice" ) {
      const choices = [...new Set((Array.isArray(p.choices) ? p.choices : [])
        .map(c => String(c ?? "").trim().slice(0, MAX_PARAM_TEXT))
        .filter(Boolean))].slice(0, MAX_CHOICES);
      if ( !choices.length ) continue;
      clean.choices = choices;
      clean.default = choices.includes(p.default) ? p.default : choices[0];
    } else if ( type === "number" ) {
      const n = Number(p.default);
      clean.default = Number.isFinite(n) ? n : 0;
    } else {
      clean.default = String(p.default ?? "").slice(0, MAX_PARAM_TEXT);
    }

    seen.add(p.key);
    out.push(clean);
  }
  return out;
}

/** A labelled field wrapper, so the two sheets lay out the same way. */
function fieldRow(text, control) {
  const wrap = document.createElement("div");
  wrap.className = "prm";
  const label = document.createElement("label");
  label.textContent = text;
  label.htmlFor = control.id ||= `f${Math.random().toString(36).slice(2, 9)}`;
  wrap.append(label, control);
  return wrap;
}

/* ---------- the fire-time prompt ---------- */

/** Fields currently on the prompt, paired with the parameter each answers. */
let promptRows = [];
/** What to do on confirm. Null whenever the sheet is closed, so it cannot fire twice. */
let promptConfirm = null;

/**
 * Ask for a tile's values. Nothing is sent from here — the callback is what fires,
 * and it runs only on "Odpal", so backing out of this sheet leaves the console
 * exactly as it was.
 * @param {object} item
 * @param {(values: object) => void} onConfirm
 */
function openPrompt(item, onConfirm) {
  const params = usableParams(item.params);
  // Every row was unusable, so there is nothing to ask. Refusing to fire would
  // strand the tile; the GM's console applies the same defaults either way.
  if ( !params.length ) return onConfirm({});

  promptRows = [];
  promptConfirm = onConfirm;
  promptTitle.textContent = item.name || "Parametry";

  promptFields.replaceChildren(...params.map(param => {
    let control;
    if ( param.type === "choice" ) {
      control = document.createElement("select");
      control.append(...param.choices.map(choice => {
        const option = document.createElement("option");
        option.value = choice;
        option.textContent = choice;
        return option;
      }));
      control.value = param.default;
    } else {
      control = document.createElement("input");
      control.type = param.type === "number" ? "number" : "text";
      // A tablet keyboard that opens on digits for a number and on letters for a
      // word is most of what makes this usable one-handed.
      if ( param.type === "number" ) control.inputMode = "decimal";
      control.value = String(param.default ?? "");
      control.autocomplete = "off";
      // Enter is "I am done typing" on a tablet keyboard; make it mean that.
      control.addEventListener("keydown", e => {
        if ( e.key === "Enter" ) confirmPrompt();
      });
    }
    control.className = "field";
    promptRows.push({ param, control });
    return fieldRow(param.label, control);
  }));

  promptSheet.hidden = false;
  // Select rather than merely focus: the common edit is "5 → 8", not "5 → 58".
  const first = promptRows[0].control;
  first.focus();
  first.select?.();
}

/** Close the prompt without firing. The only place promptConfirm is cleared. */
function closePrompt() {
  promptSheet.hidden = true;
  promptRows = [];
  promptConfirm = null;
}

/**
 * Read the fields, refuse the obviously wrong ones, and hand the rest to whoever
 * opened the sheet.
 *
 * The GM validates all of this again and would refuse the same values — this is
 * only here so a mistyped number is caught while the keyboard is still up, rather
 * than coming back as a red tile a round trip later.
 */
function confirmPrompt() {
  const onConfirm = promptConfirm;
  if ( !onConfirm ) return;
  const values = {};
  for ( const { param, control } of promptRows ) {
    control.classList.remove("bad");
    if ( param.type === "number" ) {
      const n = Number(control.value);
      if ( !control.value.trim() || !Number.isFinite(n) ) {
        control.classList.add("bad");
        control.focus();
        haptics.trigger("error");
        return showToast(`Podaj liczbę: ${param.label}`, true);
      }
      values[param.key] = n;
    } else {
      values[param.key] = String(control.value).slice(0, MAX_PARAM_TEXT);
    }
  }
  closePrompt();
  onConfirm(values);
}

$("#promptFire").addEventListener("click", confirmPrompt);
$("#promptCancel").addEventListener("click", () => {
  haptics.trigger("soft");
  closePrompt();
});

/* ---------- the edit-mode editor ---------- */

/** The item being edited, or null. Mutated live, like every other edit tool. */
let paramsItem = null;

/**
 * Open the parameter editor for one tile.
 *
 * Edits land on the item as they are typed, exactly as the size and lock tools do
 * — the board is only ever committed by saving it, so there is nothing here for a
 * cancel button to undo.
 * @param {object} item
 */
function openParamsEditor(item) {
  paramsItem = item;
  paramsTitle.textContent = item.name || "Parametry kafelka";
  paramsSheet.hidden = false;
  renderParamsEditor();
}

function renderParamsEditor() {
  const params = paramsItem?.params ?? [];
  if ( !params.length ) {
    const note = document.createElement("p");
    note.className = "hint";
    note.textContent = "Ten kafelek o nic nie pyta — odpala się od razu.";
    paramsList.replaceChildren(note);
    return;
  }
  paramsList.replaceChildren(...params.map(paramRow));
}

/**
 * One editable parameter.
 *
 * Only the controls that change the *shape* of the row re-render it: a keystroke
 * in a text field must not rebuild the field it is being typed into, or the
 * keyboard closes on every character.
 * @param {object} param
 * @returns {HTMLElement}
 */
function paramRow(param) {
  const row = document.createElement("div");
  row.className = "prm-row";

  const head = document.createElement("div");
  head.className = "prm-row__head";

  const key = document.createElement("input");
  key.className = "field";
  key.value = param.key ?? "";
  key.placeholder = "nazwa zmiennej";
  key.autocomplete = "off";
  key.spellcheck = false;
  key.classList.toggle("bad", !paramKeyOk(param.key));
  key.addEventListener("input", () => {
    param.key = key.value.trim().slice(0, MAX_PARAM_KEY);
    key.classList.toggle("bad", !paramKeyOk(param.key));
    dirty = true;
  });

  const type = document.createElement("select");
  type.className = "field";
  type.append(...PARAM_TYPES.map(([value, text]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    return option;
  }));
  type.value = param.type ?? "text";
  type.addEventListener("change", () => {
    param.type = type.value;
    // The old default belongs to the old type: 0 is not a choice and "" is not a
    // number. Start each type from something it can actually hold.
    if ( param.type === "number" ) param.default = 0;
    else if ( param.type === "choice" ) {
      param.choices ??= [];
      param.default = param.choices[0] ?? "";
    } else param.default = "";
    dirty = true;
    renderParamsEditor();
  });

  const drop = document.createElement("button");
  drop.type = "button";
  drop.className = "minibtn liquid-glass";
  drop.textContent = "✕";
  drop.addEventListener("click", () => {
    paramsItem.params = paramsItem.params.filter(p => p !== param);
    dirty = true;
    renderParamsEditor();
  });

  head.append(key, type, drop);

  const grid = document.createElement("div");
  grid.className = "prm-grid";

  const label = document.createElement("input");
  label.className = "field";
  label.value = param.label ?? "";
  label.placeholder = "etykieta na tablecie";
  label.autocomplete = "off";
  label.addEventListener("input", () => {
    param.label = label.value.slice(0, 40);
    dirty = true;
  });
  grid.append(fieldRow("Etykieta", label));

  if ( param.type === "choice" ) {
    // Comma-separated rather than a list of rows: adding four options on a tablet
    // should be one line of typing, not four taps and four fields.
    const choices = document.createElement("input");
    choices.className = "field";
    choices.value = (param.choices ?? []).join(", ");
    choices.placeholder = "opcje, po przecinku";
    choices.autocomplete = "off";
    const defaultSelect = document.createElement("select");
    defaultSelect.className = "field";

    const fillDefaults = () => {
      const options = param.choices ?? [];
      defaultSelect.replaceChildren(...options.map(choice => {
        const option = document.createElement("option");
        option.value = choice;
        option.textContent = choice;
        return option;
      }));
      if ( !options.includes(param.default) ) param.default = options[0] ?? "";
      defaultSelect.value = param.default;
      defaultSelect.disabled = !options.length;
    };

    choices.addEventListener("input", () => {
      param.choices = [...new Set(choices.value.split(",")
        .map(c => c.trim().slice(0, MAX_PARAM_TEXT))
        .filter(Boolean))].slice(0, MAX_CHOICES);
      choices.classList.toggle("bad", !param.choices.length);
      // Rebuild the default's options in place. A re-render here would take the
      // focus out of the field mid-word.
      fillDefaults();
      dirty = true;
    });
    defaultSelect.addEventListener("change", () => {
      param.default = defaultSelect.value;
      dirty = true;
    });

    choices.classList.toggle("bad", !(param.choices ?? []).length);
    fillDefaults();
    grid.append(fieldRow("Opcje", choices), fieldRow("Domyślnie", defaultSelect));
  } else {
    const dflt = document.createElement("input");
    dflt.className = "field";
    dflt.type = param.type === "number" ? "number" : "text";
    if ( param.type === "number" ) dflt.inputMode = "decimal";
    dflt.value = String(param.default ?? "");
    dflt.autocomplete = "off";
    dflt.addEventListener("input", () => {
      param.default = param.type === "number"
        ? (Number.isFinite(Number(dflt.value)) ? Number(dflt.value) : 0)
        : dflt.value.slice(0, MAX_PARAM_TEXT);
      dirty = true;
    });
    grid.append(fieldRow("Domyślnie", dflt));
  }

  row.append(head, grid);
  return row;
}

$("#paramsAdd").addEventListener("click", () => {
  if ( !paramsItem ) return;
  paramsItem.params ??= [];
  if ( paramsItem.params.length >= MAX_PARAMS ) {
    return showToast(`Najwyżej ${MAX_PARAMS} parametry na kafelek`, true);
  }
  paramsItem.params.push({ key: "", label: "", type: "number", default: 0 });
  dirty = true;
  renderParamsEditor();
});

$("#paramsDone").addEventListener("click", () => {
  const params = paramsItem?.params ?? [];
  // Half-finished rows are refused here rather than dropped on save: a parameter
  // that quietly vanished between typing it and saving is the kind of thing the
  // GM only discovers mid-session.
  const broken = params.filter(p => !paramRowOk(p));
  if ( broken.length ) {
    haptics.trigger("error");
    return showToast("Popraw pola na czerwono albo je usuń", true);
  }
  const keys = params.map(p => p.key);
  if ( new Set(keys).size !== keys.length ) {
    haptics.trigger("error");
    return showToast("Dwa parametry o tej samej nazwie", true);
  }
  if ( paramsItem ) paramsItem.params = usableParams(params);
  paramsItem = null;
  paramsSheet.hidden = true;
  // Repaint the board: the tile's ⚙ badge and its tool now say something else.
  render();
});

// Escape closes any sheet. On the prompt that is a cancel, and cancelling fires
// nothing; in the editor it is the same as "Gotowe" minus the validation, so the
// sheet closes and the board keeps what was typed; on the picker it is a plain
// dismissal. Innermost first — the prompt can be opened on top of the picker.
addEventListener("keydown", e => {
  if ( e.key !== "Escape" ) return;
  // First: it is the only sheet that can be raised over the board while edit mode
  // is on, and backing out of it is the answer that loses nothing.
  if ( !leaveSheet.hidden ) return closeLeave();
  if ( !promptSheet.hidden ) return closePrompt();
  if ( !paramsSheet.hidden ) {
    paramsItem = null;
    paramsSheet.hidden = true;
    render();
    return;
  }
  if ( !picker.hidden ) return closePicker();
  if ( !queueSheet.hidden ) return closeQueue();
  if ( !panel.hidden ) return closePanel();
  if ( !combatSheet.hidden ) return closeCombat();
  if ( !feedSheet.hidden ) closeFeed();
});

/**
 * Is the user typing into something right now? A bare "/" must reach the sheet,
 * but not out of the middle of a macro name they are half way through.
 * @param {EventTarget|null} target
 */
function isTyping(target) {
  const tag = target?.tagName;
  return (tag === "INPUT") || (tag === "TEXTAREA") || (tag === "SELECT") || !!target?.isContentEditable;
}

// A tablet with a keyboard case is a common enough setup that reaching for the
// screen to open a search box is worth avoiding. Both routes go nowhere while a
// sheet is already open, so neither can reopen the one it is standing on.
addEventListener("keydown", e => {
  if ( !picker.hidden || !promptSheet.hidden || !paramsSheet.hidden || !panel.hidden ) return;
  if ( !combatSheet.hidden || !feedSheet.hidden || !queueSheet.hidden ) return;
  const combo = ((e.key === "k") || (e.key === "K")) && (e.ctrlKey || e.metaKey);
  const slash = (e.key === "/") && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e.target);
  if ( !combo && !slash ) return;
  // Both would otherwise do something else: ⌘K is the browser's search bar and
  // "/" is quick-find in some builds.
  e.preventDefault();
  openFind();
});

/* ---------- screen wake lock ---------- */

/*
 * The console is glanceable furniture: the GM fires a macro, then talks for ten
 * minutes. A tablet that auto-locks in between turns every tap into "wake, unlock,
 * find the app, tap" — so the screen is pinned for as long as the stream is up.
 *
 * The API needs a secure context, which plain http is not (that is what the
 * Tailscale front-end in relay/README.md buys), and it is missing on iOS Safari
 * before 16.4. Every path below therefore fails silently: a console that cannot
 * hold the screen is merely a console that behaves the way it always has.
 */

/** The header glyph tracks the real lock, never the intent — see the release event. */
function paintWake() {
  wakeEl.hidden = !wakeLock;
}

/**
 * Ask for the screen lock, if it is wanted, possible, and not already held.
 * Safe to call repeatedly; that is how a lock the UA took away gets re-taken.
 */
async function acquireWakeLock() {
  // request() rejects outright on a hidden document, so there is no point asking
  // from the background — visibilitychange calls back here on the way in.
  if ( !wakeSupported || !wakeWanted || wakeLock || document.hidden ) return;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    // An await passed: the stream may have dropped, or the user may have left,
    // while the request was in flight. Do not strand a lock nobody wants.
    if ( !wakeWanted ) return void sentinel.release().catch(() => {});
    wakeLock = sentinel;
    // The UA drops the lock by itself — tab hidden, battery saver, OS policy —
    // and announces it only here. The indicator has to follow that rather than
    // assume the sentinel survives until we release it.
    sentinel.addEventListener("release", () => {
      if ( wakeLock === sentinel ) wakeLock = null;
      paintWake();
    });
    paintWake();
  } catch {
    // NotAllowedError, typically: hidden document or power saving. Nothing to do
    // and nothing the GM could act on, so nothing is said.
  }
}

/** Give the screen back. Idempotent, and safe with no lock and no API. */
async function releaseWakeLock() {
  const sentinel = wakeLock;
  wakeLock = null;
  paintWake();
  try {
    await sentinel?.release();
  } catch {
    // Already released by the UA; the sentinel is inert either way.
  }
}

/**
 * Declare whether the screen should stay awake. Driven from setStatus, so it is
 * called on every presence frame — both branches are cheap and idempotent.
 * @param {boolean} on
 */
function wantWakeLock(on) {
  wakeWanted = on;
  if ( on ) acquireWakeLock();
  else if ( wakeLock ) releaseWakeLock();
}

/* ---------- install ---------- */

/**
 * Offer installation once. The header button is the whole affordance: a banner
 * over a board of macros is exactly the kind of thing this console exists to
 * avoid, and a GM who said no once should never be asked again.
 */
const INSTALL_KEY = "gm-console-install-dismissed";
let installPrompt = null;

addEventListener("beforeinstallprompt", e => {
  // Suppress Chrome's own mini-infobar; the header button replaces it.
  e.preventDefault();
  if ( localStorage.getItem(INSTALL_KEY) ) return;   // asked once already — stay quiet
  installPrompt = e;
  installBtn.hidden = false;
});

installBtn.addEventListener("click", async () => {
  const deferred = installPrompt;
  installPrompt = null;
  installBtn.hidden = true;
  if ( !deferred ) return;
  // Remembered whatever the answer: "no" must not be re-asked, and after a "yes"
  // the next launch is the installed app and the button is pointless.
  localStorage.setItem(INSTALL_KEY, "1");
  haptics.trigger("selection");
  try {
    await deferred.prompt();
  } catch {
    // The event is single-use and expires; a stale one is not worth a message.
  }
});

// Installed from the browser's own menu rather than the button — same outcome.
addEventListener("appinstalled", () => {
  installPrompt = null;
  installBtn.hidden = true;
  localStorage.setItem(INSTALL_KEY, "1");
});

/* ---------- service worker ---------- */

/*
 * Shell-only offline cache; see sw.js, which never touches /api/*.
 *
 * navigator.serviceWorker simply does not exist over plain http, so the guard is
 * the graceful path rather than an error case, and the catch covers the rest
 * (registration blocked by settings, private mode, a 500 on sw.js). The console
 * has always worked without it and still does.
 */
if ( "serviceWorker" in navigator ) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

/* ---------- misc ---------- */

// Mobile browsers freeze SSE in background tabs; resume() above re-establishes the
// stream on return and re-arms the error handler that pagehide disarmed.
