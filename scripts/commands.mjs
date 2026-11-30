import { relayFetch } from "./relay-fetch.mjs";
import { MAX_MACRO_ID, MODULE_ID, boundedString, setFavorite } from "./boards.mjs";
import { MAX_COMBATANTS, MAX_CONDITION_LIST, MAX_FADE_MS, MAX_HP_DELTA, MAX_NAME, MAX_SOUNDS, VOLUME_SETTINGS } from "./constants.mjs";
import { config, pushState } from "./transport.mjs";
import { alpha } from "./state-slices.mjs";
import { buildCombat, currentCombat, offersStatus, readVitals, statusCatalogue, statusLabel } from "./state-combat.mjs";
import { buildFeed } from "./state-feed.mjs";
import { collator } from "./state-board.mjs";

/* -------------------------------------------- */
/*  Console commands                            */
/* -------------------------------------------- */

/*
 * A command is not a macro and never becomes one: no path below reaches
 * Macro#execute, and unpackFire strips the macroId off a command frame so it
 * cannot. What a command *is* is a write to something the GM already owns — a
 * flag, a Scene, a Playlist, a client setting.
 *
 * Which means the board, which is the authorisation list for a macro, has nothing
 * to say here. The equivalent question is the one Foundry itself asks, and each
 * handler asks it of the actual document, at the moment the tap arrives:
 *
 *   - Scene#activate throws for anyone who is not a GM
 *     (client/documents/scene.mjs:242), and activating is an update, so the test
 *     is game.user.isGM AND scene.canUserModify(game.user, "update").
 *   - A Playlist has no custom update permission, so canUserModify falls through
 *     to testUserPermission(user, "OWNER") (common/abstract/document.mjs:432-447).
 *     A full GM is OWNER of everything (line 416); an assistant is not.
 *   - A global volume is a client setting on this tab and belongs to whoever is
 *     sitting at it, so there is nothing to test beyond the connection itself —
 *     which is already master-token-only at the relay.
 *   - Running an encounter is Combat#update of {round, turn}, so the test is the
 *     one the tracker's own footer makes before it offers those buttons:
 *     canUserModify(user, "update", {round, turn}) (client/applications/sidebar/
 *     tabs/combat-tracker.mjs:224), plus the GM test its template makes. Ending one
 *     is a *delete*, which Combat leaves at the base "ASSISTANT"
 *     (common/abstract/document.mjs:145), so that is asked separately.
 *   - Damage and conditions are not Combat writes at all: the first is an update
 *     of the Actor and the second an ActiveEffect on it. So the document tested is
 *     the actor, which has no custom update permission and falls through to OWNER.
 *
 * And, as with a scene or a playlist, a request may only name what was published:
 * the encounter has to be the one in the state right now, and the combatant has to
 * be one of the rows that went out with it. A tap that was in flight while the GM
 * ended one fight and started another is refused rather than applied to the new one.
 *
 * The same predicates decide what is *published*, exactly as `canExecute` decides
 * what goes in `library`: a tablet can only name a document the console already
 * put in front of it, and naming one anyway is refused rather than looked up. And
 * as everywhere else, the tablet's claim about what it may do is never consulted;
 * a `viewer` device is stopped a layer earlier still, by the relay, which does not
 * grant it the "fire" capability at all (relay/server.mjs, ROLE_CAPS).
 */

/**
 * A document id as a bounded string, safe to look up *and* to put in a log line.
 *
 * boundedString already survives a value whose own toString throws — but the
 * refusal warnings below interpolate the id, and `{toString: 1}` in a template
 * literal throws from the refusal path itself. Refusing hostile input must not be
 * the thing that raises, so every id goes through here once and the result is what
 * gets both looked up and printed.
 * @param {unknown} id
 * @returns {string}
 */
function documentId(id) {
  return boundedString(id, "", MAX_MACRO_ID).trim();
}

/**
 * May this GM put this scene in front of the table?
 * @param {Scene} scene
 * @returns {boolean}
 */
function canControlScene(scene) {
  return !!scene && !!game.user?.isGM && scene.canUserModify(game.user, "update");
}

/**
 * May this GM work this playlist?
 * @param {Playlist} playlist
 * @returns {boolean}
 */
function canControlPlaylist(playlist) {
  return !!playlist && playlist.canUserModify(game.user, "update");
}

/**
 * The scene a request may name, or null — never "the scene it asked for".
 * @param {unknown} id
 * @returns {Scene|null}
 */
function requestedScene(id) {
  const scene = game.scenes?.get(documentId(id));
  return canControlScene(scene) ? scene : null;
}

/**
 * The playlist a request may name, or null.
 * @param {unknown} id
 * @returns {Playlist|null}
 */
function requestedPlaylist(id) {
  const playlist = game.playlists?.get(documentId(id));
  return canControlPlaylist(playlist) ? playlist : null;
}

/**
 * May this GM run this encounter?
 *
 * The same question the tracker's own footer asks before it offers the turn
 * controls: `canUserModify(user, "update", {round, turn})`
 * (client/applications/sidebar/tabs/combat-tracker.mjs:224). Combat overrides the
 * update permission with a test that lets a player past for those two fields alone
 * (common/documents/combat.mjs:76-84) — which is right for a player clicking "end
 * my turn" in their own browser and wrong for a device holding a credential, so
 * this console adds the GM test that the sidebar's own template adds
 * (templates/sidebar/tabs/combat/footer.hbs:5) and publishes nothing to anyone else.
 * @param {Combat} combat
 * @returns {boolean}
 */
function canControlCombat(combat) {
  return !!combat && !!game.user?.isGM && combat.canUserModify(game.user, "update", { round: 0, turn: 0 });
}

/**
 * May this GM write to this actor's sheet?
 *
 * Damage and conditions are not Combat writes at all — the first is an Actor
 * update and the second an ActiveEffect on it — so the permission that counts is
 * the actor's. Actor has no custom update permission, so canUserModify falls
 * through to testUserPermission(user, "OWNER") (common/abstract/document.mjs:
 * 432-447), which a full GM always passes (line 416).
 * @param {Actor} actor
 * @returns {boolean}
 */
function canControlActor(actor) {
  return !!actor && !!game.user?.isGM && actor.canUserModify(game.user, "update");
}

/**
 * The encounter a request may name, or null.
 *
 * Deliberately not `game.combats.get(id)`. Only the encounter this console is
 * publishing right now may be named, so a tap that was in flight while the GM
 * ended one fight and started another is refused instead of landing on the new
 * one — the same rule that keeps a fire to the tiles on the active board.
 * @param {unknown} id
 * @returns {Combat|null}
 */
function requestedCombat(id) {
  const wanted = documentId(id);
  const combat = currentCombat();
  if ( !combat || !canControlCombat(combat) || (combat.id !== wanted) ) return null;
  return combat;
}

/**
 * The combatant a request may name inside an encounter it already named, or null.
 *
 * Resolved out of the published slice of the turn order rather than out of the
 * whole collection, so what the tablet may act on is exactly what it was shown —
 * the same shape as looking a sound up inside its playlist.
 * @param {Combat} combat
 * @param {unknown} id
 * @returns {Combatant|null}
 */
function requestedCombatant(combat, id) {
  const wanted = documentId(id);
  if ( !combat || !wanted ) return null;
  const turns = (combat.turns ?? []).slice(0, MAX_COMBATANTS);
  return turns.find(c => c?.id === wanted) ?? null;
}

/**
 * Star or unstar a macro.
 * @param {object} payload
 * @returns {Promise<object>}  A result frame.
 */
async function commandFavorite(payload) {
  const macroId = documentId(payload.id);
  const macro = game.macros.get(macroId);
  // The same gate a search fire passes, for the same reason: only a macro this
  // console actually publishes may end up in a list this console publishes. It
  // also keeps the flag from filling with ids that name nothing.
  if ( !macro?.canExecute ) return { ok: false, text: "Nie ma takiego makra" };

  // Anything but an explicit false is "star it". The tablet only ever sends a
  // boolean, and the safe reading of a damaged one is the reversible direction.
  const on = payload.on !== false;
  const result = await setFavorite(macroId, on);
  if ( !result.ok ) return { ok: false, macro: macro.name, text: result.error };
  // setFlag raises updateUser, whose handler debounces a push 250 ms out. Force
  // one now instead: the star on every paired tablet is the only confirmation
  // the GM gets, and `force` covers a fingerprint that happens not to differ.
  await pushState(true);
  return { ok: true, macro: macro.name, text: on ? "Dodane do ulubionych" : "Usunięte z ulubionych" };
}

/**
 * Activate a scene — the single most disruptive thing this console can do, since
 * it moves every player's canvas and not just the GM's.
 *
 * Deliberately *only* activation, not viewing. "Look at this scene without moving
 * the table" is a thing the GM does at their own screen with the canvas in front
 * of them; a tablet across the table has no canvas to look at, so a `!view` would
 * be a button whose entire effect happens somewhere the tapper cannot see.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandScene(payload) {
  const scene = requestedScene(payload.id);
  if ( !scene ) {
    console.warn(`${MODULE_ID} | refused a scene this user may not activate: "${documentId(payload.id)}"`);
    return { ok: false, text: "Nie ma takiej sceny" };
  }
  // The name the panel used, not the document's — buildScenes publishes navName
  // when there is one, and a toast that calls the scene something else is a toast
  // about a different scene as far as the reader is concerned.
  const name = boundedString(scene.navName || scene.name, "", MAX_NAME);
  // Not an error, and not a no-op that reports success either: re-activating would
  // be a second database write and a second canvas draw for every player, to reach
  // the state everyone is already in.
  if ( scene.active ) return { ok: true, macro: name, text: "Ta scena już jest aktywna" };
  await scene.activate();
  return { ok: true, macro: name, text: "Scena aktywowana" };
}

/**
 * Start a playlist, or one track inside it.
 *
 * No fade argument, because Foundry has none to take: playAll() simply updates the
 * documents (client/documents/playlist.mjs:91-121) and the fade comes from the
 * stored field — PlaylistSound#fadeDuration reads `this.fade ?? this.parent?.fade`
 * (client/documents/playlist-sound.mjs:75-84) and _onStart fades in from silence
 * over it (line 250). So the console sets that field with `!fade` and lets
 * playback do what it already does, rather than inventing a parallel fade this
 * module would then have to keep in step with the sidebar's.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandPlay(payload) {
  const playlist = requestedPlaylist(payload.id);
  if ( !playlist ) {
    console.warn(`${MODULE_ID} | refused a playlist this user may not control: "${documentId(payload.id)}"`);
    return { ok: false, text: "Nie ma takiej playlisty" };
  }

  const soundId = documentId(payload.sound);
  if ( soundId ) {
    const sound = playlist.sounds.get(soundId);
    if ( !sound ) return { ok: false, macro: playlist.name, text: "Nie ma takiego utworu" };
    await playlist.playSound(sound);
    return { ok: true, macro: playlist.name, text: `▶ ${sound.name}` };
  }

  if ( !playlist.sounds.size ) return { ok: false, macro: playlist.name, text: "Ta playlista jest pusta" };
  // playAll() on a DISABLED playlist writes `playing: false` and starts nothing
  // (client/documents/playlist.mjs:98-100) — a soundboard is a rack of one-shots,
  // not a thing that plays. Say so instead of reporting a silent success.
  if ( playlist.mode === CONST.PLAYLIST_MODES.DISABLED ) {
    return { ok: false, macro: playlist.name, text: "To soundboard — wybierz konkretny dźwięk" };
  }
  await playlist.playAll();
  return { ok: true, macro: playlist.name, text: "▶ Gra" };
}

/**
 * Stop one playlist, or everything.
 *
 * The global stop is the reason this takes an optional id at all. It is the one
 * control at a table that has to work without reading anything first — the scene
 * ended, someone knocked, the music has to go — so it names nothing and stops
 * every playlist this GM may stop.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandStop(payload) {
  const wanted = documentId(payload.id);
  if ( wanted ) {
    const playlist = requestedPlaylist(wanted);
    if ( !playlist ) {
      console.warn(`${MODULE_ID} | refused a playlist this user may not control: "${wanted}"`);
      return { ok: false, text: "Nie ma takiej playlisty" };
    }
    await playlist.stopAll();
    return { ok: true, macro: playlist.name, text: "■ Zatrzymane" };
  }

  // Snapshot first: stopAll() updates the documents, and `playing` is derived from
  // them (client/documents/playlist.mjs:80-82), so iterating the live collection
  // while stopping would be reading a list that is changing underneath.
  const playing = (game.playlists?.contents ?? []).filter(p => p.playing && canControlPlaylist(p));
  if ( !playing.length ) return { ok: true, text: "Nic nie grało" };
  // Sequentially, not Promise.all: each is a separate database operation and
  // firing twenty at once at a busy world is how a stop button times out.
  for ( const playlist of playing ) await playlist.stopAll();
  return { ok: true, text: `■ Zatrzymano wszystko (${playing.length})` };
}

/**
 * Set a playlist's fade, in milliseconds.
 *
 * This is a stored document field, not a per-tap option, which is exactly why it
 * is worth exposing: set it once and every later play and stop of that playlist —
 * from the tablet, from the sidebar, from a macro — crossfades. The field is
 * `positive: true` (common/documents/playlist.mjs:51), so "no fade" is null and
 * never 0.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandFade(payload) {
  const playlist = requestedPlaylist(payload.id);
  if ( !playlist ) return { ok: false, text: "Nie ma takiej playlisty" };
  // typeof, not Number(): `Number(null)` is 0 and `Number("")` is 0, so a frame
  // that lost the field entirely would read as "no fade" and quietly rewrite the
  // GM's crossfade. A number is the only thing the tablet ever sends.
  const asked = payload.ms;
  if ( (typeof asked !== "number") || !Number.isFinite(asked) || (asked < 0) ) {
    return { ok: false, macro: playlist.name, text: "Zła długość przejścia" };
  }
  const ms = Math.min(Math.round(asked), MAX_FADE_MS);
  await playlist.update({ fade: ms > 0 ? ms : null });
  return { ok: true, macro: playlist.name, text: ms ? `Przejście ${(ms / 1000).toFixed(1)} s` : "Bez przejścia" };
}

/**
 * Set a volume: a global channel on this tab, or the tracks a playlist has up.
 *
 * Two different things behind one command because they are one thing to the
 * person holding the tablet ("quieter"), and because which one they mean is
 * decided by what they were touching, not by a second word to learn.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandVolume(payload) {
  // typeof, not Number(): `Number(null)` is 0, so a frame whose value did not
  // survive the trip would silence the table rather than being refused — the one
  // outcome that looks exactly like a working command.
  const value = payload.v;
  if ( (typeof value !== "number") || !Number.isFinite(value) ) return { ok: false, text: "Zła głośność" };
  const volume = alpha(value);

  const channel = boundedString(payload.ch, "", 32).trim();
  if ( channel ) {
    const setting = Object.hasOwn(VOLUME_SETTINGS, channel) ? VOLUME_SETTINGS[channel] : null;
    if ( !setting ) return { ok: false, text: "Nieznany kanał dźwięku" };
    // A client setting on this tab. No document changes, so nothing is published —
    // the frame this returns is the whole confirmation, which is the point: a
    // slider must not cost every paired tablet a full snapshot. AudioHelper's
    // volume hook does fire, but it only invalidates the audio slice, so the new
    // value rides the next push rather than causing one.
    await game.settings.set("core", setting, volume);
    return { ok: true, text: `${Math.round(volume * 100)}%`, volume, channel };
  }

  const playlist = requestedPlaylist(payload.id);
  if ( !playlist ) return { ok: false, text: "Nie ma takiej playlisty" };
  // Foundry has no per-playlist volume — volume is a PlaylistSound field
  // (common/documents/playlist-sound.mjs:50) — so "this playlist, quieter" means
  // the tracks it currently has up. That is also what keeps it cheap: one or two
  // embedded updates, never a write per track in a hundred-track playlist.
  const updates = playlist.sounds.filter(s => s.playing).map(s => ({ _id: s.id, volume }));
  if ( !updates.length ) return { ok: false, macro: playlist.name, text: "Nic tu nie gra" };
  await playlist.updateEmbeddedDocuments("PlaylistSound", updates);
  return { ok: true, macro: playlist.name, text: `${Math.round(volume * 100)}%`, volume };
}

/**
 * List one playlist's tracks, for the tablet that asked.
 *
 * The reason this is a command and not a slice of the published state: a world's
 * sounds run to the hundreds, they change almost never, and only the tablet that
 * expanded a playlist wants them. The relay routes a result back to the asking
 * device alone (relay/server.mjs, the POST /api/result handler), so this reaches
 * one screen instead of every paired one — and the broadcast keeps carrying only
 * what is playing.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandSounds(payload) {
  const playlist = requestedPlaylist(payload.id);
  if ( !playlist ) return { ok: false, text: "Nie ma takiej playlisty" };
  const sounds = [];
  for ( const sound of playlist.sounds ) {
    if ( sounds.length >= MAX_SOUNDS ) break;
    sounds.push({
      id: sound.id,
      name: boundedString(sound.name, "(bez nazwy)", MAX_NAME),
      volume: alpha(sound.volume),
      ...(sound.playing ? { playing: true } : {}),
      ...(sound.repeat ? { repeat: true } : {})
    });
  }
  // No `text`: this frame is an answer to a question, not a verdict on an action,
  // and a toast reading "18 utworów" over the list the GM is already looking at
  // would be noise. The page keys on `sounds` and consumes it silently.
  return { ok: true, id: playlist.id, sounds };
}

/* -------------------------------------------- */
/*  Combat commands                             */
/* -------------------------------------------- */

/**
 * How an encounter is named in a toast: its own title when the GM gave it one, and
 * where the fight is otherwise, because "Starcie" alone tells nobody anything.
 * @param {Combat} combat
 * @returns {string}
 */
function combatLabel(combat) {
  const name = boundedString(combat?.name, "", MAX_NAME).trim();
  return name || `Starcie · runda ${Number(combat?.round ?? 0)}`;
}

/**
 * Where the encounter stands now, for the line under the toast.
 * @param {Combat} combat
 * @returns {string}
 */
function turnLine(combat) {
  if ( !combat?.started ) return "Walka jeszcze się nie zaczęła";
  const who = boundedString(combat.combatant?.name, "", MAX_NAME);
  return `Runda ${Number(combat.round ?? 0)}${who ? ` · ${who}` : " · niczyja tura"}`;
}

/**
 * Step the encounter one turn forward or back.
 *
 * A plain tap on the tablet, with no hold. The recoverable direction argument that
 * lets the global stop be a plain tap applies here in both directions at once: the
 * undo for "next" is "previous" and vice versa, both are one tap, and both are
 * published side by side on the same row.
 *
 * Starting is folded in rather than given a command of its own, because it is what
 * "forward" means in a tracker on round 0 — but it must be Combat#startCombat and
 * not Combat#nextTurn. nextTurn on round 0 quietly becomes nextRound
 * (client/documents/combat.mjs:269), which sets the round to 1 without raising
 * `combatStart` or refreshing the effect registry (client/documents/combat.mjs:
 * 207-215) — the two things every duration-tracking system hangs off. A fight that
 * began without them is a fight whose effects never expire.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandTurn(payload) {
  const combat = requestedCombat(payload.id);
  if ( !combat ) {
    console.warn(`${MODULE_ID} | refused a turn change for an encounter that is not on the console: "${documentId(payload.id)}"`);
    return { ok: false, text: "To starcie już się nie toczy" };
  }
  // Two literals and nothing else, for the reason commandFade takes no Number():
  // a direction that did not survive the trip must be refused, not rounded towards
  // one of the two things it might have meant.
  const direction = payload.d;
  if ( (direction !== 1) && (direction !== -1) ) {
    return { ok: false, macro: combatLabel(combat), text: "Nie wiadomo, w którą stronę" };
  }

  if ( direction === 1 ) {
    if ( !combat.started ) {
      await combat.startCombat();
      return { ok: true, macro: combatLabel(combat), text: turnLine(combat) };
    }
    await combat.nextTurn();
  } else {
    // previousTurn on round 0 returns without writing anything
    // (client/documents/combat.mjs:305). Say so rather than report a step back
    // that never happened.
    if ( !combat.started ) return { ok: true, macro: combatLabel(combat), text: "Walka jeszcze się nie zaczęła" };
    await combat.previousTurn();
  }
  return { ok: true, macro: combatLabel(combat), text: turnLine(combat) };
}

/**
 * End the encounter.
 *
 * Combat#endCombat() is not called, on purpose: it is a DialogV2.confirm whose yes
 * branch is `this.delete()` (client/documents/combat.mjs:324-332). That dialog
 * opens on the GM's laptop — the screen the tablet exists so nobody has to walk
 * back to — and would leave the tap unanswered until somebody found it. So the
 * console deletes the document itself and the *tablet* asks the question, with the
 * deliberate hold, in front of the person who tapped.
 *
 * That hold is not decoration. Deleting a Combat throws away the initiative order,
 * every combatant's place in it and the round count, and no tap puts them back —
 * unlike a wrong turn, which is one tap back, and unlike damage, which is a number
 * applied the other way. This is the one control on the combat sheet where being
 * wrong costs the table a re-roll of initiative, so it is the one that is guarded.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandEndCombat(payload) {
  const combat = requestedCombat(payload.id);
  if ( !combat ) {
    console.warn(`${MODULE_ID} | refused an end for an encounter that is not on the console: "${documentId(payload.id)}"`);
    return { ok: false, text: "To starcie już się nie toczy" };
  }
  // Deleting is a different permission from updating: Combat declares none of its
  // own for it, so it falls back to the base "ASSISTANT" (common/abstract/
  // document.mjs:145), which is a role test rather than an ownership one. Asked
  // here rather than assumed from canControlCombat, which asked about `update`.
  if ( !combat.canUserModify(game.user, "delete") ) {
    return { ok: false, macro: combatLabel(combat), text: "Brak uprawnień do zakończenia starcia" };
  }
  const name = combatLabel(combat);
  await combat.delete();
  return { ok: true, macro: name, text: "Starcie zakończone" };
}

/**
 * Apply damage or healing to one combatant.
 *
 * The tablet sends a signed number and nothing else. It never names an attribute,
 * a path or a document field: which field this number touches is worked out here,
 * by readVitals, from the token's own bars — the same resolution that decided what
 * to publish in the first place. So the worst a forged payload can do is a wrong
 * amount on a combatant the console already published, and never a write to some
 * other part of the actor.
 *
 * No hold guard, and that is a decision rather than an omission. A hold exists to
 * stop a control a pocket or a sleeve could fire; this one cannot be fired that
 * way, because it takes a number that somebody has to type first, and the console
 * refuses a zero and a missing one outright. What a hold would actually buy here
 * is a pause before a *wrong number*, and a hold does not check numbers. So the
 * amount is the guard, and the deliberate gesture is spent where a stray tap really
 * would cost something nobody can give back — ending the encounter.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandHitPoints(payload) {
  const combat = requestedCombat(payload.id);
  if ( !combat ) return { ok: false, text: "To starcie już się nie toczy" };
  const combatant = requestedCombatant(combat, payload.who);
  if ( !combatant ) {
    console.warn(`${MODULE_ID} | refused a combatant that is not on the console: "${documentId(payload.who)}"`);
    return { ok: false, macro: combatLabel(combat), text: "Nie ma takiego uczestnika" };
  }
  const name = boundedString(combatant.name, "", MAX_NAME);
  const actor = combatant.actor;
  if ( !canControlActor(actor) ) return { ok: false, macro: name, text: "Nie możesz zmieniać tej postaci" };

  const vitals = readVitals(combat, combatant);
  // The same answer the state gave, re-derived now: a system that shows nothing on
  // the tablet must also refuse to be written through it.
  if ( !vitals ) return { ok: false, macro: name, text: "Ten system nie pokazuje tu punktów życia" };
  if ( !vitals.editable ) return { ok: false, macro: name, text: "Tego pola nie da się stąd zmienić" };

  // typeof, not Number(): `Number(null)` is 0 and a zero is refused below, so a
  // frame that lost its value would be refused either way — but this says which.
  const asked = payload.d;
  if ( (typeof asked !== "number") || !Number.isFinite(asked) ) {
    return { ok: false, macro: name, text: "Zła wartość" };
  }
  const delta = Math.trunc(Math.min(Math.max(asked, -MAX_HP_DELTA), MAX_HP_DELTA));
  if ( !delta ) return { ok: false, macro: name, text: "Podaj ile" };

  // Foundry's own generic path, and the one a system overrides when it has rules
  // of its own about taking damage — temporary hit points, damage reduction, an
  // automatic "dead" status. Core clamps a bar to [0, max] and fires a cancellable
  // `modifyTokenAttribute` hook on the way (client/documents/actor.mjs:414-427).
  await actor.modifyTokenAttribute(vitals.attribute, delta, true, vitals.type === "bar");

  // Read back rather than compute: whatever the system did to the number is the
  // number the GM needs to see, and a clamp or a rule of its own is exactly the
  // case where our arithmetic would be wrong.
  const after = readVitals(combat, combatant) ?? vitals;
  const total = (after.max !== null) ? `${after.value}/${after.max}` : `${after.value}`;
  return { ok: true, macro: name, text: `${delta > 0 ? "+" : ""}${delta} → ${total}` };
}

/**
 * Put a condition on a combatant, or take it off.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandCondition(payload) {
  const combat = requestedCombat(payload.id);
  if ( !combat ) return { ok: false, text: "To starcie już się nie toczy" };
  const combatant = requestedCombatant(combat, payload.who);
  if ( !combatant ) return { ok: false, macro: combatLabel(combat), text: "Nie ma takiego uczestnika" };
  const name = boundedString(combatant.name, "", MAX_NAME);
  const actor = combatant.actor;
  if ( !canControlActor(actor) ) return { ok: false, macro: name, text: "Nie możesz zmieniać tej postaci" };

  // Matched by scanning the catalogue, never by indexing it — see statusCatalogue.
  // Actor#toggleStatusEffect throws on an id it does not know
  // (client/documents/actor.mjs:554), and refusing hostile input must not be the
  // thing that raises.
  const wanted = documentId(payload.status);
  const status = statusCatalogue().find(s => (s.id === wanted) && offersStatus(s, actor));
  if ( !status ) {
    console.warn(`${MODULE_ID} | refused an unknown status effect: "${wanted}"`);
    return { ok: false, macro: name, text: "Nie ma takiego stanu" };
  }

  // Anything but an explicit false means "put it on", exactly as a star does: the
  // tablet only ever sends a boolean, and the safe reading of a damaged one is the
  // direction that is one more tap to undo.
  const on = payload.on !== false;
  await actor.toggleStatusEffect(status.id, { active: on });
  return { ok: true, macro: name, text: `${statusLabel(status)} — ${on ? "nałożone" : "zdjęte"}` };
}

/**
 * List the conditions this world offers, for the tablet that asked.
 *
 * A command and not a slice of the state, for the reason `!sounds` is: the
 * catalogue is a world-level constant of a few dozen entries that changes
 * essentially never, only the device that opened a combatant wants it, and the
 * combat slice is the one thing here republished on every single turn. What the
 * broadcast does carry is which conditions are actually on — a handful of ids per
 * row — so the sheet marks a fetched catalogue against live state rather than
 * against the answer it happened to get.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandConditions(payload) {
  const combat = requestedCombat(payload.id);
  if ( !combat ) return { ok: false, text: "To starcie już się nie toczy" };
  const combatant = requestedCombatant(combat, payload.who);
  if ( !combatant ) return { ok: false, text: "Nie ma takiego uczestnika" };
  const actor = combatant.actor;

  const conds = [];
  for ( const status of statusCatalogue() ) {
    if ( conds.length >= MAX_CONDITION_LIST ) break;
    if ( !offersStatus(status, actor) ) continue;
    conds.push({
      id: boundedString(status.id, "", MAX_NAME),
      name: statusLabel(status) || boundedString(status.id, "", MAX_NAME)
    });
  }
  conds.sort((a, b) => collator().compare(a.name, b.name));
  // No `text`, for the same reason a track listing carries none: this answers a
  // question the sheet asked and is not a verdict on anything.
  return { ok: true, id: combat.id, who: combatant.id, conds };
}

/* -------------------------------------------- */
/*  Chat feed command                           */
/* -------------------------------------------- */

/**
 * The recent chat with the private messages filled in, for the tablet that asked.
 *
 * The one command here whose authorisation is not a question about a document,
 * because there is no document to ask about: "may this device read a whisper" is a
 * question about the *device*, and the console cannot see devices at all — the
 * relay does not tell it which one sent a frame, on purpose.
 *
 * So this leans on the boundary that already exists rather than inventing a second
 * one. A `viewer` is granted "connect" and nothing else (relay/server.mjs,
 * ROLE_CAPS), so its POST /api/fire is refused with a 403 before any of this runs
 * and no fire frame is ever emitted; a `console` device is the GM's own, the one
 * already trusted to run arbitrary board macros and rewrite the board. That is the
 * same split every other command relies on, and it is enforced two layers below
 * this file rather than by anything the page claims about itself.
 *
 * What this adds on top is that the answer goes to one screen: the relay routes a
 * result by the waiting device's token (relay/server.mjs, the POST /api/result
 * handler), so a whisper fetched by the GM's tablet does not reach the one lying
 * face-up on the table — which is the whole reason the broadcast could not carry it.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function commandFeed(payload) {
  // Belt and braces, and cheap. Every other path into this module is already
  // GM-only — the connection needs the master token and ready() returns early for
  // anyone else — but this is the one handler whose whole job is to hand over
  // things a non-GM must not have, so it says so itself.
  if ( !game.user?.isGM ) return { ok: false, text: "Tylko MG może czytać ukryte wiadomości" };
  // No `text`: this answers a question the sheet asked and is not a verdict on an
  // action, exactly as a track listing and a condition catalogue are not.
  return { ok: true, feed: buildFeed(true).feed };
}

/**
 * The encounter with its hidden combatants filled in, for the GM's own device.
 *
 * The broadcast publishes a hidden combatant as a stub (buildCombat), for the same
 * reason it stubs a whisper; this is `!feed` for the tracker, answered to the asking
 * device alone and refused to a viewer by the relay.
 * @returns {Promise<object>}
 */
async function commandCombat() {
  if ( !game.user?.isGM ) return { ok: false, text: "Tylko MG może widzieć ukrytych uczestników" };
  const { combat } = buildCombat(true);
  return combat ? { ok: true, combat } : { ok: false, text: "To starcie już się nie toczy" };
}

/**
 * Every console command, by name. A table rather than a chain so that adding one
 * is adding one line here plus a handler, and so an unknown name is refused in
 * exactly one place.
 * @type {Record<string, (payload: object) => Promise<object>>}
 */
const COMMANDS = {
  fav: commandFavorite,
  scene: commandScene,
  play: commandPlay,
  stop: commandStop,
  fade: commandFade,
  vol: commandVolume,
  sounds: commandSounds,
  turn: commandTurn,
  endcombat: commandEndCombat,
  hp: commandHitPoints,
  cond: commandCondition,
  conds: commandConditions,
  feed: commandFeed,
  combat: commandCombat
};

/**
 * Handle a `fire` frame that is an instruction to the console rather than a macro.
 *
 * Nothing here runs anything, and nothing here reaches game.macros.execute. It is
 * answered on the ordinary result channel so the tablet gets the same round trip,
 * the same latency figure and the same toast it gets for a run.
 * @param {string} reqId
 * @param {object} request  As unpacked by unpackFire.
 */
async function runCommand(reqId, { command, payload, damaged }) {
  // Same rule as a damaged parameter tail: a command whose payload did not
  // survive the trip must fail rather than fall through to a default, since the
  // default for "star this" would be starring the wrong thing — and the default
  // for "stop this playlist" would be stopping every one of them.
  if ( damaged ) {
    console.warn(`${MODULE_ID} | a console command arrived unreadable`, command);
    return postResult(reqId, { ok: false, text: "Polecenie nie dotarło w całości" });
  }
  // Object.hasOwn, not a bare lookup: "constructor" and "toString" are names too,
  // and a frame naming one must be an unknown command rather than a call into
  // Object.prototype.
  if ( !Object.hasOwn(COMMANDS, command) ) {
    console.warn(`${MODULE_ID} | refused an unknown console command: "${command}"`);
    return postResult(reqId, { ok: false, text: "Nieznane polecenie konsoli" });
  }

  try {
    postResult(reqId, await COMMANDS[command](payload));
  } catch ( err ) {
    // Everything a handler touches can reject for reasons that are Foundry's and
    // not the tablet's — a database write refused, a scene mid-migration. The
    // tablet gets the message rather than a silence it would time out on.
    console.error(`${MODULE_ID} | console command "${command}" failed`, err);
    postResult(reqId, { ok: false, text: err.message });
  }
}

/**
 * @param {string} reqId    Echoed back exactly as received: request ids belong to
 *                          the relay, which routes the answer by them. Nothing
 *                          here mints or reinterprets one.
 * @param {object} payload
 */
async function postResult(reqId, payload) {
  const cfg = config();
  if ( !cfg ) return;
  try {
    const res = await relayFetch(cfg, "/api/result", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reqId, ...payload })
    });
    // fetch rejects only on a network failure, so a 401/403 arrives here as a
    // perfectly resolved promise and the tablet would sit waiting in silence.
    if ( !res.ok ) throw new Error(`relay said ${res.status}`);
  } catch ( err ) {
    console.warn(`${MODULE_ID} | could not report result`, err);
  }
}


export { canControlCombat, canControlPlaylist, canControlScene, postResult, runCommand };
