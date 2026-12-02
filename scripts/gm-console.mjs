/**
 * GM Console — streams a tablet-editable macro console to an external relay and
 * executes macros on request, reporting back what they actually did.
 *
 * Foundry has no server-side extension point: module code only ever runs in a
 * browser client. So this tab is the executor. It opens an outbound SSE stream
 * to a small relay, which the tablet talks to over plain HTTP.
 */

import { PairingApp } from "./pairing-app.mjs";
import { LINK_SETTINGS } from "./link.mjs";
import { sync } from "./shared/sync/index.mjs";
import {
  MAX_KEY,
  MAX_LABEL,
  MAX_MACRO_ID,
  MODULE_ID,
  applyParams,
  boardLabel,
  boardRev,
  boundedString,
  describeParams,
  macroTraits,
  readActiveBoard,
  readCollection,
  readFavorites,
  saveActiveGroups,
  setFavorite
} from "./boards.mjs";
import { config, disconnect, parked, pushState, reconnect, scheduleFeedPush, schedulePush } from "./transport.mjs";
import { SCENE_FIELDS, TOKEN_FIELDS, invalidate } from "./state-slices.mjs";
import { affectsCombat, currentCombat, effectActor, publishedCombatId } from "./state-combat.mjs";
import { buildState } from "./state-board.mjs";

export { MODULE_ID };


/* -------------------------------------------- */
/*  Settings                                    */
/* -------------------------------------------- */

/**
 * This module's handles in the shared sync library (scripts/shared/sync, a vendored
 * copy of dev-shared/moinen-sync; only S9 settings is used). Taken in init, never
 * later: moinen-sync 0.2.7's bus reads itself before it is defined when sync() is
 * first called once Foundry is already "ready" (bus.mjs, io.ready runs its callback
 * synchronously), which threw out of the ready hook here.
 */
let syncLib = null;

Hooks.once("init", () => {
  syncLib = sync(MODULE_ID);
  const { StringField, BooleanField } = foundry.data.fields;

  // onChange is the *only* path that rebuilds the connection. Foundry fires it
  // exactly once per real change — a client setting whose value did not actually
  // differ returns before calling it (client/helpers/client-settings.mjs:322-327)
  // — so callers must never also poke reconnect() themselves, or every credential
  // change would build and tear down two EventSources.
  game.settings.register(MODULE_ID, "relayUrl", {
    name: "GMCONSOLE.Settings.RelayUrl.Name",
    hint: "GMCONSOLE.Settings.RelayUrl.Hint",
    scope: "client", config: true,
    type: new StringField({ required: true, blank: true, initial: "" }),
    onChange: () => reconnect()
  });

  // Not config: true — the token is obtained from the relay with a one-time
  // bootstrap code and rotated from the pairing window, never hand-typed.
  game.settings.register(MODULE_ID, "token", {
    scope: "client", config: false,
    type: new StringField({ required: true, blank: true, initial: "" }),
    onChange: () => reconnect()
  });

  game.settings.register(MODULE_ID, "enabled", {
    name: "GMCONSOLE.Settings.Enabled.Name",
    hint: "GMCONSOLE.Settings.Enabled.Hint",
    scope: "client", config: true,
    type: new BooleanField({ initial: true }),
    onChange: () => reconnect()
  });

  // Operational log lines (connected, parked, migrated) only while this is on
  // (debug.mjs, cleanup GMC-9). Warnings and errors are always logged.
  game.settings.register(MODULE_ID, "debug", {
    name: "GMCONSOLE.Settings.Debug.Name",
    hint: "GMCONSOLE.Settings.Debug.Hint",
    scope: "client", config: true,
    type: new BooleanField({ initial: false })
  });

  game.settings.registerMenu(MODULE_ID, "pairing", {
    name: "GMCONSOLE.Settings.Pairing.Name",
    label: "GMCONSOLE.Settings.Pairing.Label",
    hint: "GMCONSOLE.Settings.Pairing.Hint",
    icon: "fa-solid fa-qrcode",
    type: PairingApp,
    restricted: true
  });
});

/* -------------------------------------------- */
/*  Lifecycle                                   */
/* -------------------------------------------- */

Hooks.once("ready", () => {
  if ( !game.user.isGM ) return;

  game.modules.get(MODULE_ID).api = {
    reconnect, pushState, buildState, disconnect, config,
    readCollection, readActiveBoard,
    openPairing: () => new PairingApp().render({ force: true })
  };

  Hooks.on("updateUser", user => {
    if ( user.id === game.user.id ) schedulePush("board", "library");
  });
  for ( const hook of ["createMacro", "updateMacro", "deleteMacro"] ) {
    // Both slices: the library is obviously the macros, and a tile's published
    // name and image are read off the macro it points at.
    Hooks.on(hook, () => schedulePush("board", "library"));
  }

  /*
   * Audio. Every one of these is a document change, which is the whole reason the
   * panel needs nothing of its own to remember: "what is playing" is a field on a
   * PlaylistSound in the world database, so it is the same answer before and after
   * the GM reloads their tab, and this only has to notice that it moved.
   *
   * Playlist#playAll and friends update the parent and its embedded sounds in one
   * operation, so a single tap raises several of these; they all land in the same
   * debounced push, and pushState drops it if the payload did not actually change.
   */
  for ( const name of ["Playlist", "PlaylistSound"] ) {
    for ( const verb of ["create", "update", "delete"] ) {
      Hooks.on(`${verb}${name}`, () => schedulePush("audio"));
    }
  }

  /*
   * The two global channel volumes are the exception to all of that: they are
   * client settings on this tab, not documents, so none of the hooks above says a
   * word when they move. That was fine while the audio slice was rebuilt on every
   * push — the value was simply re-read — and stopped being fine the moment the
   * slice started being cached, because nothing invalidated it and the number the
   * tablet showed was then the one that happened to be set when the console last
   * rebuilt. It never moved again, whether the GM dragged Foundry's own sidebar
   * slider or the tablet asked for a change.
   *
   * `invalidate`, not `schedulePush`. The design that publishes nothing for a
   * volume nudge is deliberate and still holds: a slider drag must not cost every
   * paired tablet the boards, the library, the scenes and the encounter, and the
   * tablet that moved it is confirmed by its own result frame. This restores what
   * the design actually promised — that the value is re-read on the next push that
   * happens anyway — rather than adding a push per drag.
   *
   * AudioHelper raises both from the setting's own onChange
   * (client/audio/helper.mjs:335, 355), so they fire for the sidebar slider and for
   * the tablet's `!vol` alike.
   */
  for ( const hook of ["globalPlaylistVolumeChanged", "globalAmbientVolumeChanged"] ) {
    Hooks.on(hook, () => invalidate("audio"));
  }

  // Scenes the tablet lists. createScene/deleteScene are unconditional — the list
  // gained or lost a row — while an update is filtered to the fields that are
  // actually published, because a Scene document is written for reasons that have
  // nothing to do with any of them.
  Hooks.on("createScene", () => schedulePush("scenes"));
  // "board" as well: a deleted scene's board keeps its key, and its label falls
  // back from the scene's name to the stored one (boardLabel).
  Hooks.on("deleteScene", () => schedulePush("scenes", "board"));

  // Which board is active follows the scene, so republish when that changes.
  //
  // canvasReady is the one hook that covers both halves of "the GM is now
  // somewhere else". Merely viewing another scene goes Scene#view ->
  // canvas.draw (client/documents/scene.mjs:273-281), and drawing ends in
  // Hooks.call("canvasReady") (client/canvas/board.mjs:1243). *Activating* a
  // scene reaches the same place: the update operation calls _onActivate on
  // every client (client/documents/scene.mjs:1233-1234) and that calls view()
  // (client/documents/scene.mjs:1401-1403). So a scene-update hook would be
  // redundant for the normal case and, worse, would fire on every unrelated
  // edit to the scene — a token move updates the Scene document too.
  //
  // The one case canvasReady cannot cover is no-canvas mode, where canvas.draw
  // never runs at all: there the activated scene is the only notion of "where
  // the GM is", and updateScene filtered to an actual activation is what sees it
  // change. Both routes end in the same debounced push, and pushState drops a
  // push whose payload is unchanged, so the overlap costs nothing.
  /*
   * Combat. Its own slice with its own hooks, because it is the one thing here
   * that moves several times a minute: a turn change must not cost every paired
   * tablet a re-walk of the boards and a re-map of three hundred macros.
   *
   * Every one of these is a document change, so — exactly as with audio — the
   * console has nothing of its own to remember. Whose turn it is, the round, the
   * initiative order and every hit point are fields on Combat, Combatant and
   * Actor documents in the world database, which is why the panel is the same
   * after the GM reloads their tab as it was before, and why a change the GM
   * makes on the laptop reaches the tablet with no extra plumbing at all.
   *
   * There is no `combatEnd` hook in v14 — the only "combatEnd" in the source is an
   * ActiveEffect expiry event (client/documents/combat.mjs:678) — so an encounter
   * ending is seen as `deleteCombat`, and `combatTurn`/`combatRound` are not used
   * either: they fire *before* the update and only on the client that initiated it
   * (client/documents/combat.mjs:293-294), while `updateCombat` fires on every
   * client after the fact, which is the one that must be right when the GM works
   * the tracker on their laptop.
   */
  for ( const name of ["Combat", "Combatant"] ) {
    for ( const verb of ["create", "update", "delete"] ) {
      Hooks.on(`${verb}${name}`, () => schedulePush("combat"));
    }
  }

  // Which encounter `game.combat` names is not a document field: it is the
  // tracker's `viewed`, reassigned inside every tracker render
  // (client/applications/sidebar/tabs/combat-tracker.mjs:105-113). The GM cycling
  // encounters in the sidebar changes it with no document hook at all, and the
  // tablet kept showing the old fight while every tap on it was refused by
  // requestedCombat as "no longer running". Republish only when the viewed
  // encounter actually differs from the one last published, so the tracker's
  // frequent ordinary renders cost nothing.
  Hooks.on("renderCombatTracker", () => {
    if ( (currentCombat()?.id ?? null) !== publishedCombatId ) schedulePush("combat");
  });

  // Hit points live on the Actor, so this is the hook that carries damage — and
  // it carries it for an unlinked token too, since ActorDelta#_onUpdate re-emits
  // it for the synthetic actor (client/documents/actor-delta.mjs:225). It fires
  // for every actor edit in the world, most of which have nothing to do with the
  // fight, so it is filtered to the encounter being published.
  Hooks.on("updateActor", actor => {
    if ( affectsCombat(actor) ) schedulePush("combat");
  });

  // Conditions are ActiveEffects; `Actor#statuses` is rebuilt from them on every
  // data preparation (client/documents/actor.mjs:247-261). Which effects, though,
  // is the whole of this: the loop that fills `statuses` walks
  // `allApplicableEffects()`, and that yields the transferred effects of every one
  // of the actor's Items as well as the actor's own (client/documents/actor.mjs:
  // 310-318). So an effect whose parent is an Item is just as much a condition on
  // the actor — which is why the actor is resolved through effectActor rather than
  // taken as `effect.parent`.
  for ( const verb of ["create", "update", "delete"] ) {
    Hooks.on(`${verb}ActiveEffect`, effect => {
      if ( affectsCombat(effectActor(effect)) ) schedulePush("combat");
    });
  }

  /*
   * And the Items themselves. An item created with its effects already on it — the
   * ordinary way a condition arrives in most systems, since dragging a "Poisoned"
   * item onto a sheet creates the item and its embedded effects in one operation —
   * raises no `createActiveEffect` at all, so without this the tablet kept showing
   * the conditions from before it, and kept showing a combatant as alive after the
   * item that marked them defeated was dropped on them (`Combatant#isDefeated`
   * reads `actor.statuses`, client/documents/combatant.mjs:124-126).
   *
   * Deliberately not filtered to a list of fields, unlike updateToken. There is no
   * such list to write: a system that derives an effect's `disabled` from whether
   * the item is equipped changes what the actor's statuses are by writing
   * `system.equipped` and nothing else, and no field name here would survive the
   * next system. The filter that matters is affectsCombat — this fires only for
   * items on the handful of actors in the encounter being published.
   */
  for ( const verb of ["create", "update", "delete"] ) {
    Hooks.on(`${verb}Item`, item => {
      if ( affectsCombat(item?.parent) ) schedulePush("combat");
    });
  }

  // A token moves constantly during a fight and writes its document every time,
  // so this is filtered twice over: to the fields the slice actually publishes,
  // and to the encounter. A combatant's name and image fall back to the token's
  // (client/documents/combatant.mjs:166-167) and the hit points are read through
  // the token's bars, which is why those four fields and no others.
  Hooks.on("updateToken", (token, changed) => {
    if ( !TOKEN_FIELDS.some(field => field in changed) ) return;
    if ( affectsCombat(token?.actor) ) schedulePush("combat");
  });

  /*
   * Chat. The one slice with a scheduler of its own — see scheduleFeedPush — because
   * it is the only thing here that can fire twenty times in a combat round, and the
   * relay replaces the whole snapshot on every push.
   *
   * All three verbs, so the feed tracks edits and deletions and not merely arrivals.
   * That is not politeness: buildFeed re-reads game.messages every time, so a deleted
   * message leaves the tablet on the next push instead of sitting there — and the
   * message most likely to be deleted in a hurry is the one that was whispered to the
   * wrong person. An edited roll simply re-publishes with its new total.
   *
   * `updateChatMessage` fires for every client's edits (client/data/client-backend.mjs:
   * 337), `create` at :164 and `delete` at :466, so a message posted or removed on a
   * player's machine reaches the tablet exactly as one posted here does.
   */
  for ( const verb of ["create", "update", "delete"] ) {
    Hooks.on(`${verb}ChatMessage`, () => scheduleFeedPush());
  }

  Hooks.on("canvasReady", () => schedulePush("board", "scenes", "combat"));
  Hooks.on("updateScene", (scene, changed) => {
    // Which board is served follows the active scene, and the panel marks it. So
    // does which encounter is in front of the GM: game.combats.combats is filtered
    // to the current scene (client/documents/collections/combat-encounters.mjs:45).
    if ( "active" in changed ) return schedulePush("board", "scenes", "combat");
    // A scene board is labelled with the scene's current name (boardLabel), both
    // in the tablet's header and in its board list, so a rename has to rebuild the
    // board slice too or the tablet keeps the old name until something else moves.
    if ( "name" in changed ) return schedulePush("scenes", "board");
    // Everything else the scene list publishes. A token move, a fog update or a
    // lighting tweak writes the Scene document too and must not cost every paired
    // tablet a state frame.
    if ( SCENE_FIELDS.some(field => field in changed) ) schedulePush("scenes");
  });

  // The token is a client setting, so it lives in this browser's localStorage and
  // every tab of the same profile shares it, but onChange (the reconnect) runs only
  // in the tab that wrote it. A rotation from another tab ends this tab's stream at
  // the relay, and its 401 probe can latch the old token as rejected before the new
  // one is even written. The storage event fires in every *other* tab, so it is the
  // one place this tab learns of the new credential; never in the writing tab, so it
  // does not double that tab's own reconnect.
  //
  // The same holds for the other two connection settings: switching the console
  // off, or pointing it at another relay, in one tab must take every other tab of
  // the profile with it, or those tabs keep running taps they can no longer
  // answer.
  //
  // Through the shared sync library's S9 settings.watch (cleanup GMC-3): source
  // "storage" is exactly "another tab of this browser wrote it"; this tab's own
  // write arrives as "client" and is left to onChange. One reconnect per changed
  // key, as before. Not covered any more: localStorage.clear() from another tab
  // (a null key), which the library does not report.
  syncLib.settings.watch(LINK_SETTINGS, (key, value, { source }) => {
    if ( source === "storage" ) reconnect();
  });

  // A tab the relay parked for a newer one takes the link back when the GM
  // returns to it. Only on the GM's own action, so tabs cannot evict each other
  // in a loop.
  //
  // Deliberately not the sync library's S1 page.acting() (cleanup GMC-3): which tab
  // holds the link is decided by the relay (gen on the stream, its per-token cap),
  // and the link settings are per browser profile, so the user's S1 acting page can
  // sit in a browser with no relay configured at all while a configured tab
  // elsewhere would then stay silent.
  const unpark = () => {
    if ( parked && (document.visibilityState === "visible") ) reconnect();
  };
  document.addEventListener("visibilitychange", unpark);
  window.addEventListener("focus", unpark);

  reconnect();
});

export { config, disconnect, pushState, reconnect };
