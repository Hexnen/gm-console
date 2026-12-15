import { MAX_KEY, MAX_LABEL, MAX_MACRO_ID, MODULE_ID, applyParams, boardLabel, boundedString, describeParams, readActiveBoard, saveActiveGroups } from "./boards.mjs";
import { CAPTURE_MAX_MS, CAPTURE_MS, COMMAND_PREFIX, MAX_COMMAND, MAX_FIRE_PAYLOAD, PARAM_SEPARATOR } from "./constants.mjs";
import { pushState } from "./transport.mjs";
import { plainText } from "./state-slices.mjs";
import { postResult, runCommand } from "./commands.mjs";

/* -------------------------------------------- */
/*  Layout                                      */
/* -------------------------------------------- */

/**
 * The tile a fire request is allowed to refer to, or null — the whitelist of what
 * a tablet may run, and now also the authority on what it may run it *with*.
 * Rebuilt per call rather than cached: the boards live in a user flag that the
 * GM, another of their tabs, or the tablet itself can change at any moment, and
 * the active board changes whenever the GM looks at another scene, so a stale
 * whitelist would either refuse a legitimate tile or keep a removed one alive.
 *
 * Only the *active* board counts. A macro parked on some other scene's board is
 * not on the console the tablet can see, so a tap claiming it did not come from
 * a tile the GM put in front of themselves.
 *
 * `locator` disambiguates the case the parameter feature makes ordinary: the same
 * macro on two tiles with different declared parameters — "obrażenia" defaulting
 * to 5 next to one defaulting to 8. It selects a tile; it can never widen what may
 * be run, because the item it picks still has to be the requested macro and its
 * parameters still come from here.
 *
 * A locator that does not resolve fails closed, and so does a request that carries
 * none. Resolving by macro id alone used to be the fallback for a client older than
 * the locator, and it reads as harmless — "same macro either way" — but it is the
 * one answer this must never give: it picks *some* tile with that id, so a frame
 * naming no position was resolved against a tile on whichever board happened to be
 * active, with a lock the user never held and parameters they never typed. An
 * orphaned hold on the tablet posts exactly that frame — fireBody()'s bare branch
 * sends the macro id and nothing else when locate() cannot place the item
 * (relay/public/index.html) — so the fallback was the step that turned a malformed
 * request into a run of a guarded macro.
 *
 * Every legitimate tap now carries a locator: a tile tap reads its position at tap
 * time (tapOrigin), and a prompt captures it before the modal opens rather than
 * after it closes. So "no locator" no longer names a client, it names a frame that
 * lost the only thing that says which tile the user touched — and there is no such
 * thing as running that safely. The one caller with genuinely no tile is the search
 * sheet, which never reaches here: executeMacro resolves nothing for `via: "search"`
 * and authorises it against the published library instead.
 * @param {string} macroId
 * @param {{group: string, index: number}|null} locator
 * @param {{key: string, board: object}} [active]  The board to resolve against;
 *   read here by default, passed in by a caller that already has it in hand.
 * @returns {object|null}  The stored item, never a copy the caller sent.
 */
function findBoardItem(macroId, locator, active = readActiveBoard()) {
  // No position, no tile. Asked before the walk, so there is no branch below in
  // which a match without a locator can be picked up by accident later.
  if ( !locator ) return null;
  for ( const group of active.board.groups ?? [] ) {
    const items = group?.items ?? [];
    for ( let i = 0; i < items.length; i++ ) {
      if ( !items[i]?.macroId || (String(items[i].macroId) !== macroId) ) continue;
      if ( (group.id === locator.group) && (i === locator.index) ) return items[i];
    }
  }
  // Named a tile and it is not there any more: refuse, and let the caller say so.
  return null;
}

/**
 * Split a `fire` frame into the macro to run, the values to run it with, and the
 * tile they were typed on.
 *
 * The values arrive packed into `macroId` because the relay rebuilds that frame
 * from exactly three fields — `reqId`, `macroId`, `device` (relay/server.mjs, the
 * POST /api/fire handler) — and drops everything else the tablet posted, while
 * forwarding the value of `macroId` verbatim. `data.args`/`data.tile` are read
 * first, so the moment the relay does forward fields of its own the packing
 * becomes dead weight and can be deleted from both ends without a flag day.
 *
 * Nothing here is trusted: this only decides what was *asked for*. What is
 * permitted is decided by findBoardItem and applyParams against the stored board.
 * @param {object} data
 * @returns {{macroId: string, args: unknown, tile: object|null, board: string,
 *            damaged: boolean, command: string, payload: object, via: string}}
 */
function unpackFire(data) {
  let raw = String(data?.macroId ?? "").slice(0, MAX_FIRE_PAYLOAD);
  let packed = null;
  let damaged = false;
  const cut = raw.indexOf(PARAM_SEPARATOR);
  if ( cut >= 0 ) {
    const tail = raw.slice(cut + 1);
    raw = raw.slice(0, cut);
    try {
      packed = JSON.parse(tail);
    } catch {
      packed = null;
    }
    // A tail that will not parse means values were sent and did not survive the
    // trip — a relay that clipped the field, a truncated frame. This must fail,
    // loudly: treating it as "no values" would fall through to the declared
    // defaults and run the tile with numbers nobody chose, which is the one
    // outcome worse than not running it at all.
    if ( !packed || (typeof packed !== "object") || Array.isArray(packed) ) damaged = true;
  }

  const at = data?.tile ?? packed?.at ?? null;
  const tile = (at && (typeof at === "object") && (typeof at.group === "string") && Number.isInteger(at.index))
    // Bounded to what a stored group id can actually be (sanitizeGroups caps it at
    // MAX_LABEL), so a megabyte-long "group" never reaches a string comparison.
    ? { group: at.group.slice(0, MAX_LABEL), index: at.index }
    : null;

  // A console command, not a macro — see COMMAND_PREFIX. Separated here so that
  // nothing downstream has to wonder whether "!fav" might be a document id: a
  // command frame comes out with an empty macroId and can never reach execution.
  const command = raw.startsWith(COMMAND_PREFIX) ? raw.slice(1, MAX_COMMAND + 1) : "";

  // Which board the tap was made against. Bounded to what a stored board key can
  // be (sanitizeKey caps it at MAX_KEY), so a megabyte-long "board" never reaches
  // a string comparison. Empty means "the client said nothing", which is the only
  // thing a client older than this field can say — see executeMacro.
  const board = boundedString(data?.board ?? packed?.board, "", MAX_KEY);

  return {
    macroId: command ? "" : raw.slice(0, MAX_MACRO_ID),
    args: data?.args ?? packed?.args ?? null,
    tile,
    board,
    damaged,
    command,
    // Never used as anything but a bag of already-bounded reads. Same rule as
    // `args`: this says what was asked for, not what is allowed.
    payload: (packed && !Array.isArray(packed)) ? packed : {},
    // Which surface the tap came from. Compared against the one literal that
    // means anything rather than carried through, so an unknown value can only
    // ever fall back to the strict board path.
    via: ((data?.via === "search") || (packed?.via === "search")) ? "search" : "tile"
  };
}

/**
 * Persist a layout sent up from a tablet into the board it was edited against.
 *
 * Everything arriving here is hostile until proved otherwise — the relay only
 * checks that `groups` is an array — which is why the sanitising lives in
 * boards.mjs and is shared with the import path.
 *
 * A refusal is reported back down the same result channel a fire uses, so the
 * tablet can keep the edit and say why it did not go up. Without that the only
 * trace would be a notification on the GM's own screen, and the tablet would go
 * on believing it had saved — which is how a refusal turns into the same lost
 * edit it was added to prevent.
 * @param {string} reqId    The relay's id for this save, or "" from a relay that
 *                          predates the acknowledgement.
 * @param {unknown} groups
 * @param {unknown} board   `{key, rev}` naming the board the tablet edited.
 * @returns {Promise<void>}
 */
async function saveLayout(reqId, groups, board) {
  const expect = (board && (typeof board === "object") && !Array.isArray(board)) ? board : null;
  const result = await saveActiveGroups(groups, expect);
  if ( !result.ok ) {
    // Both ends hear about it: the GM, because a tablet's save just bounced off
    // their console and they are the one who moved it; the tablet, because it is
    // holding the only copy of the edit.
    console.warn(`${MODULE_ID} | refused a layout from another board: ${result.error}`);
    ui.notifications.warn(`GM Console: ${result.error}`);
    if ( reqId ) await postResult(reqId, { ok: false, text: result.error, layout: { key: result.key } });
    return;
  }
  await pushState(true);
  // The identity to edit against from here on. The tablet cannot compute it — the
  // fingerprint is over what was *stored*, sanitising and all — and without it the
  // next save of the same session would be refused as stale.
  if ( reqId ) await postResult(reqId, { ok: true, text: "Układ zapisany", layout: { key: result.key, rev: result.rev } });
}

/* -------------------------------------------- */
/*  Chat capture                                */
/* -------------------------------------------- */

/**
 * Runs currently watching chat.
 *
 * Both hooks involved are global: `createChatMessage` fires for every client's
 * messages, and Foundry's "error" hook for every failure anywhere in the client.
 * So an observed event can only be attributed to a run when exactly one run could
 * possibly have produced it — otherwise two taps in flight would report each
 * other's output.
 * @type {Set<{isChat: boolean, messages: ChatMessage[], error: Error|null, ambiguous: boolean}>}
 */
const captures = new Set();
/** Hook ids, held only while at least one run is watching. @type {{chat: number, error: number}|null} */
let captureHooks = null;

/**
 * Start watching for output belonging to one macro run.
 * @param {boolean} isChat  Whether the macro is a chat macro (only those can raise Macro#_executeChat).
 * @returns {object}        The capture context, to be passed back to endCapture.
 */
function beginCapture(isChat) {
  const capture = { isChat, messages: [], error: null, ambiguous: false };
  captures.add(capture);
  captureHooks ??= {
    chat: Hooks.on("createChatMessage", onCapturedMessage),
    error: Hooks.on("error", onCapturedError)
  };
  return capture;
}

/** @param {object} capture */
function endCapture(capture) {
  captures.delete(capture);
  if ( captures.size || !captureHooks ) return;
  Hooks.off("createChatMessage", captureHooks.chat);
  Hooks.off("error", captureHooks.error);
  captureHooks = null;
}

/**
 * Give an observed event to the single run that must have caused it. With more
 * than one candidate there is no way to tell which did, so nobody takes it and
 * every candidate is marked so it can admit the gap instead of guessing.
 * @param {object[]} candidates
 * @param {(capture: object) => void} assign
 */
function claim(candidates, assign) {
  if ( candidates.length === 1 ) assign(candidates[0]);
  else for ( const capture of candidates ) capture.ambiguous = true;
}

/** @param {ChatMessage} message */
function onCapturedMessage(message) {
  // Every player's rolls arrive through this hook as their documents sync in.
  // Only a message this user authored can be output of a macro this tab ran.
  if ( message?.author?.id !== game.user.id ) return;
  claim([...captures], capture => capture.messages.push(message));
}

/**
 * @param {string} location  The method that caught the error.
 * @param {Error} error
 */
function onCapturedError(location, error) {
  // Macro#execute for a chat macro is
  //   ui.chat.processMessage(...).catch(err => Hooks.onError("Macro#_executeChat", err, ...))
  // (client/documents/macro.mjs:107-115), so the rejection never reaches our await
  // and the promise resolves undefined. Hooks.onError re-emits it as the "error"
  // hook (client/helpers/hooks.mjs:187) — the only place the failure is still
  // visible, and the reason a bad /roll used to flash the tile green.
  if ( location !== "Macro#_executeChat" ) return;
  claim([...captures].filter(c => c.isChat), capture => { capture.error = error; });
}

/* -------------------------------------------- */
/*  Execution + result reporting                */
/* -------------------------------------------- */

/**
 * Turn whatever a macro produced into one short human-readable line.
 * @param {unknown} result             The macro's return value.
 * @param {ChatMessage[]} messages     Messages it posted while running.
 * @returns {string}
 */
function describeOutcome(result, messages) {
  const parts = [];
  for ( const msg of messages ) {
    const rolls = msg.rolls ?? [];
    if ( rolls.length ) parts.push(rolls.map(r => r.total).join(", "));
    else {
      const text = plainText(msg.content);
      if ( text ) parts.push(text);
    }
  }
  if ( !parts.length && (result !== undefined) && (result !== null) ) {
    if ( typeof result === "object" ) {
      if ( result.total !== undefined ) parts.push(String(result.total));
      else if ( result.name ) parts.push(String(result.name));
    } else parts.push(String(result));
  }
  return parts.join(" · ").slice(0, 180);
}

/**
 * Run a macro and report the outcome back to the tablet that asked for it.
 * @param {string} reqId       The relay's request id, echoed back untouched.
 * @param {object} request     As unpacked by unpackFire.
 */
async function executeMacro(reqId, request) {
  const { macroId, args, tile, board, damaged, command, via } = request;
  // A command frame is not a run at all and shares none of what follows.
  if ( command ) return runCommand(reqId, request);
  if ( damaged ) {
    console.warn(`${MODULE_ID} | a fire request arrived with unreadable parameters`, request);
    return postResult(reqId, { ok: false, text: "Parametry nie dotarły w całości — spróbuj jeszcze raz" });
  }

  /*
   * Two ways in, and only one of them is the board.
   *
   * A paired tablet is a credential, not a trusted peer: the relay forwards
   * whatever it posted as `macroId` verbatim (relay/server.mjs, the POST
   * /api/fire handler). Handing that to game.macros.get() unchecked means a
   * stolen device token can run any script macro in the world as the GM —
   * arbitrary JS from a device. The board is the GM's own arrangement, so it is
   * also the authorisation list, and for a tap on a tile that check below is
   * untouched: same function, same locator, same refusal.
   *
   * The search sheet has no tile, so that question has no answer for it, and the
   * lazy fix — drop the check when the tablet says "this came from search" — is
   * exactly the "anything goes" that must not happen. What this console *can*
   * still verify, entirely from its own state, is four things:
   *
   *  1. The macro is one it publishes. buildState's library is
   *     game.macros.contents.filter(m => m.canExecute); the same predicate is
   *     re-evaluated below at fire time, never read from a cache and never taken
   *     from the request. canExecute is Foundry's own permission model —
   *     testUserPermission(user, "LIMITED") (client/documents/macro.mjs:40-41,
   *     63-64) — so a macro this GM may not run is refused whichever way it was
   *     asked for.
   *  2. A search fire carries no values. The only bytes a tablet sends that reach
   *     a macro *body* are the parameter scope, and the schema for that lives on
   *     a tile. With no tile there is no schema, so any args at all are refused
   *     outright rather than guessed at.
   *  3. A guard the GM attached anywhere still applies. macroTraits() gathers
   *     `confirm` across every board, and buildState publishes it on the library
   *     entry, so a macro marked dangerous on some scene's board is held-to-fire
   *     in the search sheet too. That decision is the console's, not the tablet's.
   *  4. It is logged as what it is, below, so the GM can see off-board runs.
   *
   * What this does *not* claim: it is not a narrower set than the tablet can
   * already reach. This same credential may POST /api/layout, and saveActiveGroups
   * stores whatever macro ids it sends — so a device could already put any library
   * macro on the board and then fire it, in three steps instead of one. The board
   * check's real job was never to contain a stolen token (the relay and the pairing
   * token are that boundary); it is to make the GM's arrangement the authority on
   * what a tap *means* — which parameters, which guard, which tile. Search keeps
   * every one of those properties and skips only the detour, and unlike the detour
   * it leaves the GM's board exactly as they left it.
   *
   * ...and only one board. Which board is active follows the GM's own scene, so
   * it can change between the tap and this frame — the tablet was offline and the
   * tap sat in its queue, the GM walked the party into the next room, a prompt was
   * left open on a tile that is no longer on screen. The tile the user meant is
   * then simply not here, and every answer this console could give is about some
   * other tile: another board's version of the same macro, with another board's
   * parameters and another board's lock. So the tap names the board it was made
   * against and a mismatch is refused. Said differently: the locator answers
   * "which tile", and this answers "of which board" — a locator is only meaningful
   * relative to one.
   *
   * A tap that names no board is a client older than the field. It keeps exactly
   * the behaviour it has always had: resolved against whatever is active now.
   */
  const active = readActiveBoard();
  if ( board && (board !== active.key) && (via !== "search") ) {
    console.warn(`${MODULE_ID} | refused a tap made on board "${board}" while "${active.key}" is active`);
    return postResult(reqId, {
      ok: false,
      text: `Kafelek pochodzi z innej planszy („${boardLabel(board, active.collection.boards[board])}”)`
    });
  }

  const item = (via === "search") ? null : findBoardItem(macroId, tile, active);
  if ( !item && (via !== "search") ) {
    // Two refusals, not one, because they ask two different things of the GM: a
    // locator that no longer resolves means the board moved under a tap that was
    // legitimate when it was made — a tablet to refresh, not one to suspect —
    // while a frame that named no tile at all is not a stale tap but a malformed
    // one. Nothing the tablet sends any more lacks a position, so this is either a
    // tile whose hold outlived the board it was drawn on or something that was
    // never a tap; either way the console has no idea which tile is meant, and the
    // answer that used to be given (the first tile carrying that macro, on
    // whatever board is active now) was a guess with a macro on the end of it.
    console.warn(`${MODULE_ID} | refused a fire ${tile ? "whose tile is gone" : "that named no tile"}: "${macroId}"`);
    return postResult(reqId, {
      ok: false,
      text: tile
        ? "Ten kafelek zniknął z planszy — odśwież konsolę"
        : "To dotknięcie nie wskazało kafelka — odśwież tablet i spróbuj ponownie"
    });
  }

  // A tile that declares parameters is a tile the user is asked to fill in, so a
  // tap on it always carries values — the page opens the prompt before it fires.
  // Values-free plus a declaration therefore means the two ends disagree about
  // what this tile is, and the old answer to that was to quietly run the macro on
  // the stored defaults: numbers nobody was shown, let alone chose. Refuse.
  if ( item?.params?.length && ((args === null) || (args === undefined)) ) {
    console.warn(`${MODULE_ID} | refused a values-free tap on a tile that declares parameters: "${macroId}"`);
    return postResult(reqId, { ok: false, text: "Ten kafelek prosi teraz o parametry — odśwież konsolę" });
  }

  const macro = game.macros.get(macroId);
  if ( !macro ) return postResult(reqId, { ok: false, text: "Nie ma takiego makra" });

  // Macro#execute() only warns and returns undefined when the user may not run
  // it (client/documents/macro.mjs:82-85) — it does not throw. Without this
  // check the call below "succeeds", and the tablet flashes the tile green for
  // a macro that never ran.
  if ( !macro.canExecute ) {
    return postResult(reqId, {
      ok: false,
      macro: macro.name,
      text: "Brak uprawnień do uruchomienia tego makra"
    });
  }

  // Point 2 above. applyParams would refuse these anyway — with no declaration
  // every key is an unknown one — but the message it produces names the key, as
  // though the tile had merely drifted. This one says what actually happened, and
  // says it before the macro's name has been used for anything.
  if ( (via === "search") && (args !== null) && (args !== undefined) ) {
    console.warn(`${MODULE_ID} | refused values on a search fire of "${macro.name}"`, args);
    return postResult(reqId, {
      ok: false,
      macro: macro.name,
      text: "Makro z wyszukiwarki odpala się bez parametrów — użyj kafelka"
    });
  }

  // The declaration is read back out of `item`, i.e. out of the console's own
  // stored board — never out of the request. The tablet says which values it
  // typed; it does not get to say which values the tile accepts, any more than it
  // gets to say which macros are on the board. A search fire has no item, so this
  // is `applyParams(undefined, null)`: an empty declaration, an empty scope, and
  // a call identical to the one a plain unparameterised tile has always made.
  const applied = applyParams(item?.params, args);
  if ( !applied.ok ) {
    console.warn(`${MODULE_ID} | refused parameters for "${macro.name}": ${applied.error}`, args);
    return postResult(reqId, { ok: false, macro: macro.name, text: applied.error });
  }
  const scope = applied.values;
  // What actually ran, for the console log and the tablet's toast. Empty for an
  // ordinary tile, so nothing about those lines changes.
  const shown = describeParams(item?.params, scope);
  // Point 4: an off-board run is the one thing the GM cannot see on their own
  // board, so it is the one that has to leave a trace in their own console.
  if ( via === "search" ) console.log(`${MODULE_ID} | search fire (not on the board): "${macro.name}"`);
  /** @param {string} text */
  const withParams = text => (shown ? [shown, text].filter(Boolean).join(" · ") : text);

  const isChat = macro.type === "chat";
  const capture = beginCapture(isChat);
  // Released here as well as in `finally`, for the run whose macro never settles
  // (CAPTURE_MAX_MS); endCapture is safe to call twice.
  const expire = setTimeout(() => endCapture(capture), CAPTURE_MAX_MS);
  const started = performance.now();
  try {
    // A chat macro reads only scope.speaker (client/documents/macro.mjs:87) and
    // ignores the rest, so parameters on one are reported but never seen by the
    // command; a script macro receives each key as a variable of that name
    // (client/documents/macro.mjs:139-147). Passing {} where nothing is declared
    // is identical to the old no-argument call — execute() defaults to {} anyway.
    const result = await macro.execute(scope);
    // Macros that post asynchronously need a beat before we read the chat.
    await new Promise(r => setTimeout(r, CAPTURE_MS));
    const ms = Math.round(performance.now() - started);

    // A chat macro's failure only ever surfaces through the "error" hook; see
    // onCapturedError. Report it as the failure it is.
    if ( capture.error ) {
      return postResult(reqId, { ok: false, macro: macro.name, text: withParams(capture.error.message), ms });
    }

    let text = describeOutcome(result, capture.messages);
    if ( !text ) {
      // Nothing to show. Say which kind of nothing rather than implying a clean
      // silent success: another run was in flight and the output could not be
      // told apart, or a chat macro resolved undefined, which processMessage also
      // does when a hook cancels the message
      // (client/applications/sidebar/tabs/chat.mjs:867,883).
      if ( capture.ambiguous ) text = "Wykonane — wynik nieznany (kilka makr naraz)";
      else if ( isChat ) text = "Wysłane — wynik nieznany";
    }
    postResult(reqId, { ok: true, macro: macro.name, text: withParams(text), ms });
  } catch ( err ) {
    console.error(`${MODULE_ID} | macro "${macro.name}" failed`, err);
    ui.notifications.error(`GM Console: ${macro.name} — ${err.message}`);
    postResult(reqId, { ok: false, macro: macro.name, text: withParams(err.message) });
  } finally {
    clearTimeout(expire);
    endCapture(capture);
  }
}


export { executeMacro, saveLayout, unpackFire };
