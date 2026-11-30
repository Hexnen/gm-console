import { boardLabel, boardRev, macroTraits, readActiveBoard, readFavorites } from "./boards.mjs";
import { absoluteImage, buildAudio, buildScenes, slice } from "./state-slices.mjs";
import { buildCombat } from "./state-combat.mjs";
import { buildFeed } from "./state-feed.mjs";

/** The last collator built, with the language it was built for. */
let collatorCache = null;

/**
 * Sort in the language actually in use (game.i18n.lang, set by
 * client/helpers/localization.mjs:223) rather than a hardcoded "pl". The fallback
 * is not paranoia about Foundry's own tags but about a translation module
 * registering a malformed one: Intl throws on those, and a throw here would take
 * down every state push.
 *
 * Cached per language. Every caller passes this to Array#sort as
 * `(a, b) => collator().compare(...)`, so it runs once per *comparison*, and
 * building an ICU collator is far from free: a three-hundred-macro library cost
 * ~2,500 constructions, about 10 ms on each library rebuild instead of ~0.2 ms.
 * @returns {Intl.Collator}
 */
function collator() {
  const lang = game.i18n?.lang;
  if ( collatorCache?.lang === lang ) return collatorCache.collator;
  let made;
  try {
    made = new Intl.Collator(lang);
  } catch {
    made = new Intl.Collator();
  }
  collatorCache = { lang, collator: made };
  return made;
}

/** The board the tablet renders, and which of the GM's boards it is. */
function buildBoard() {
  const { key, board, collection } = readActiveBoard();
  const groups = board.groups.map(g => ({
    id: g.id,
    name: g.name,
    items: g.items.map(it => {
      const macro = game.macros.get(it.macroId);
      return {
        macroId: it.macroId,
        size: it.size ?? "1x1",
        confirm: !!it.confirm,
        // Published so the tablet can build the prompt, and left absent on a tile
        // that declares none — the page tests for length, and an empty array on
        // every ordinary tile would only inflate every state frame. It is a copy
        // of the board's declaration for display; the copy that decides what runs
        // is re-read from storage in executeMacro.
        ...(it.params?.length ? { params: it.params } : {}),
        name: macro?.name ?? "(usunięte)",
        img: absoluteImage(macro?.img),
        // The tablet greys a tile out on this flag. It used to be joined by an
        // `executable` flag for macros the GM can see but no longer run; nothing
        // ever read it, and a tap on such a tile is now refused and reported by
        // executeMacro, so publishing a second unread flag bought nothing.
        missing: !macro
      };
    })
  }));

  return {
    groups,
    // Additive only. `groups` still carries the one board the tablet renders, so
    // the page keeps working untouched; these say *which* board that is, and
    // which version of it. The page echoes both back on a save and on every tap,
    // which is what lets this console tell "the board I showed you" apart from
    // "whatever happens to be in front of me now" — see saveActiveGroups and
    // executeMacro. Still information, never an instruction: nothing the tablet
    // sends can select a board, it can only fail to match the active one.
    board: { key, name: board.name, label: boardLabel(key, board), rev: boardRev(board) },
    boards: Object.entries(collection.boards).map(([k, b]) => ({
      key: k,
      label: boardLabel(k, b),
      active: k === key
    }))
  };
}

/** Every macro available to add to the board or fire from the search sheet. */
function buildLibrary() {
  const { collection } = readActiveBoard();

  // What the GM's own boards say about each macro, gathered across all of them.
  // This is what a search result inherits: the guard, and the fact that the macro
  // normally asks for something. Computed once per push, not per entry.
  const traits = macroTraits(collection);

  // canExecute, not visible: the console exists to run things, and a macro the
  // GM can see but not execute would only ever produce a failed tap. This is also
  // the whole set a search fire may name — see the long note in executeMacro.
  const library = game.macros.contents
    .filter(m => m.canExecute)
    .map(m => {
      const trait = traits.get(m.id);
      return {
        id: m.id,
        name: m.name,
        img: absoluteImage(m.img),
        // Both present only when true, for the same reason a tile omits an empty
        // `params`: most macros carry neither, and a `false` on every entry of a
        // three-hundred-macro library would inflate every state frame for nothing.
        // `asks` is deliberately a flag and not the declaration — a search result
        // is not a tile and must not look like one that could be filled in.
        ...(trait?.confirm ? { confirm: true } : {}),
        ...(trait?.asks ? { asks: true } : {})
      };
    })
    .sort((a, b) => collator().compare(a.name, b.name));

  return {
    library,
    // The GM's stars, in the order they were made. Published unpruned: an id
    // whose macro is gone, or one the GM can no longer execute, is simply not in
    // `library` and the tablet drops it when it resolves the two against each
    // other. Pruning here would mean a flag write on every state build — one for
    // every scene change and every macro edit — to fix something nobody sees.
    favorites: readFavorites()
  };
}

/**
 * Snapshot the whole console: the board, the macro library, the scenes the GM can
 * put in front of the table and the music they can work.
 *
 * Assembled from cached slices — see the note above `slices`. The arrays it hands
 * back are the cached ones, so nothing may mutate what it reads here; every
 * consumer (pushState, the module api) only serialises them.
 * @returns {object}
 */
function buildState() {
  return {
    world: game.world.title,
    user: game.user.name,
    origin: window.location.origin,
    updatedAt: Date.now(),
    ...slice("board", buildBoard),
    ...slice("library", buildLibrary),
    ...slice("scenes", buildScenes),
    // Spread, not nested, and absent when there is no encounter: `combat` in the
    // state *is* the fact that a fight is on, which is what the tablet's button
    // keys on. Its own slice because it changes on every turn while nothing else
    // does — see the note above `slices`.
    ...slice("combat", buildCombat),
    // Always an array, unlike `combat`, which is absent when there is no fight: an
    // empty feed is a real answer ("nobody has said anything") and the tablet's
    // button should exist for it, whereas an absent one means the GM's console is
    // older than this feature and the button should not.
    ...slice("feed", buildFeed),
    // Nested rather than spread flat: everything about the music is one thing the
    // page turns on or off together, and a `playlists` next to `library` at the
    // top level would read as a second macro list.
    audio: slice("audio", buildAudio)
  };
}


export { buildState, collator };
