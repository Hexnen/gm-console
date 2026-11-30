import { MODULE_ID, boundedString } from "./boards.mjs";
import { MAX_NAME, MAX_PLAYING, MAX_PLAYLISTS, MAX_SCENES, VOLUME_SETTINGS } from "./constants.mjs";
import { collator } from "./state-board.mjs";
import { canControlPlaylist, canControlScene } from "./commands.mjs";

/* -------------------------------------------- */
/*  State                                       */
/* -------------------------------------------- */

/**
 * Resolve an image path to an absolute URL — the tablet is served from a
 * different origin than Foundry and cannot resolve relative paths.
 * @param {string} img
 * @returns {string}
 */
function absoluteImage(img) {
  if ( !img ) return "";
  if ( /^(https?:)?\/\//.test(img) || img.startsWith("data:") ) return img;
  const route = foundry.utils?.getRoute?.("/") ?? "/";
  try {
    return new URL(img, `${window.location.origin}${route}`).href;
  } catch {
    return img;
  }
}

/* -------------------------------------------- */
/*  Untrusted markup                            */
/* -------------------------------------------- */

/**
 * Parses inertly, once, for every call.
 *
 * A document produced by DOMParser has no browsing context, so nothing in it
 * loads or executes. Assigning innerHTML on a detached <div> is not equivalent:
 * that node still belongs to the live document, and Chromium fetches its <img>
 * sources — enough for an `onerror` payload in a player-authored chat message to
 * run script in the GM's tab, which is exactly the content passing through here.
 *
 * It sits up here, above the slices, because it now has two callers rather than
 * one: a macro's chat output on the way to a toast, and every message body on the
 * way into the feed. Both are arbitrary HTML written by players and modules, and
 * both must leave this file as text and nothing else — the tablet page has no
 * innerHTML anywhere and must never need one.
 */
const domParser = new DOMParser();

/**
 * Strip markup so chat content can be shown as plain text.
 * @param {string} html
 * @returns {string}
 */
function plainText(html) {
  if ( !html ) return "";
  const doc = domParser.parseFromString(String(html), "text/html");
  return (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim();
}

/**
 * The same text, but with every element boundary left as a space.
 *
 * `textContent` runs adjacent elements together, so the dice template's
 * `<div>1d20 + 5</div><h4>17</h4>` becomes the single run "1d20 + 517" and the
 * total is no longer a number anybody can find in it. That costs nothing when the
 * text is only being *shown* — which is why plainText is left exactly as it is,
 * and why what is published is still its output — but it is fatal to a test that
 * asks whether a number appears. A space before every `<` cannot change how the
 * markup parses (whitespace between elements is only ever text) and cannot change
 * what any element contains.
 * @param {string} html
 * @returns {string}
 */
function spacedText(html) {
  return plainText(String(html ?? "").replace(/</g, " <"));
}

/* -------------------------------------------- */
/*  State slices                                */
/* -------------------------------------------- */

/*
 * The state is pushed whole to every paired tablet on every change, because the
 * relay stores one snapshot and replaces it outright (relay/server.mjs, the POST
 * /api/state handler) — a partial push would blank whatever it left out. So the
 * only two levers that exist are *what goes in* and *how often it is rebuilt*,
 * and the panel leans on both:
 *
 *  - What: the audio slice carries playlists and the sounds that are actually
 *    playing, never the world's sound library. A playlist's contents are fetched
 *    on demand by the one tablet that opened it (the `!sounds` command), so a
 *    world with three hundred tracks costs the broadcast nothing.
 *  - How often: a volume nudge publishes *nothing at all*. The global channel
 *    volumes are client settings on this tab, so there is no document to change;
 *    the tablet's slider is confirmed by its own result frame, and the value is
 *    only re-read on the next push that happens anyway. That last part is a
 *    promise the slice cache can break, so it is kept by an explicit invalidation
 *    from AudioHelper's own volume hooks — see the ready() handlers. Invalidating
 *    without publishing is the whole trick: nothing goes out now, but nothing is
 *    stale when something does.
 *  - And when a push does happen, only the slice whose hook fired is rebuilt.
 *    Turning the music down used to mean re-walking every board for macroTraits
 *    and re-mapping three hundred macros; now it re-reads the playlists.
 *
 * Correctness rests on every slice being invalidated by a hook that must fire for
 * the underlying data to have changed — see the ready() handlers, which name
 * their slices. A slice nobody invalidates is a console frozen on stale data, so
 * the bias throughout is to invalidate more than strictly necessary: `board` and
 * `library` go together everywhere because a tile's name is read off its macro.
 */
const slices = new Map();

/**
 * A cached slice of the published state, built on first use after invalidation.
 * @param {string} name
 * @param {() => object} build
 * @returns {object}
 */
function slice(name, build) {
  if ( !slices.has(name) ) slices.set(name, build());
  return slices.get(name);
}

/** @param {...string} names  Slices to rebuild on the next push. */
function invalidate(...names) {
  for ( const name of names ) slices.delete(name);
}

/** Scene fields the panel publishes; an update touching none of them changes nothing here. */
const SCENE_FIELDS = ["name", "navName", "navigation", "navOrder", "thumb", "ownership"];

/**
 * Token fields the combat slice reads. A token is written on every step it takes,
 * and a fight is mostly steps, so anything not in this list must cost nothing.
 * `bar1`/`bar2` are here because they say *which* attribute the hit points are
 * read from (common/documents/token.mjs:81-88), not because they hold a value.
 */
const TOKEN_FIELDS = ["name", "texture", "bar1", "bar2", "hidden"];

/**
 * Round a 0..1 volume to something that survives a round trip without turning
 * every push into a new fingerprint. Foundry stores these as AlphaField with a
 * 0.01 step (common/documents/playlist-sound.mjs:51), so two decimals is the
 * whole of the information.
 * @param {unknown} value
 * @returns {number}
 */
function alpha(value) {
  const n = Number(value);
  if ( !Number.isFinite(n) ) return 0;
  return Math.round(Math.min(Math.max(n, 0), 1) * 100) / 100;
}

/**
 * The scenes this GM may actually put in front of the table.
 *
 * `canUserModify(user, "update")` is the equivalent of a macro's `canExecute`:
 * Scene has no custom permission for update, so it falls through to
 * testUserPermission(user, "OWNER") (common/abstract/document.mjs:432-447), which
 * a full GM always passes (line 416) and an assistant only passes on a scene they
 * own. Activation additionally throws for a non-GM inside Foundry itself
 * (client/documents/scene.mjs:242), so the panel lists exactly what a tap could
 * actually do — and the same predicate is re-evaluated when the tap arrives.
 * @returns {{scenes: object[]}}
 */
function buildScenes() {
  // Both are getters that walk the collection; `current` additionally reads the
  // `canvas` global (client/documents/collections/scenes.mjs:40-44) and would
  // throw in a tab that has none, which would take the whole push down.
  let viewedId = null;
  let activeId = null;
  try {
    viewedId = game.scenes?.viewed?.id ?? null;
    activeId = game.scenes?.active?.id ?? null;
  } catch ( err ) {
    console.warn(`${MODULE_ID} | could not read which scene is in view`, err);
  }

  const scenes = [];
  for ( const scene of game.scenes?.contents ?? [] ) {
    if ( scenes.length >= MAX_SCENES ) break;
    if ( !canControlScene(scene) ) continue;
    scenes.push({
      id: scene.id,
      // navName is what the GM chose to call it on the nav bar; it is often the
      // shorter, table-facing name, which is the one wanted on a tablet.
      name: boundedString(scene.navName || scene.name, "(bez nazwy)", MAX_NAME),
      // Both present only when true — most scenes are neither, and a pair of
      // `false`s on every row of a hundred-scene world is pure weight.
      ...((scene.id === activeId) ? { active: true } : {}),
      ...((scene.id === viewedId) ? { viewed: true } : {}),
      // Foundry generates scene thumbnails as base64 and stores them in this same
      // field (client/documents/scene.mjs:1021-1027), and twenty of those would be
      // a megabyte pushed to every tablet on every change. Only a real path is
      // published; a world using generated thumbs simply gets a text list, which
      // is the right trade for a control surface that has to arrive instantly.
      ...(scene.thumb && !String(scene.thumb).startsWith("data:")
        ? { img: absoluteImage(scene.thumb) }
        : {})
    });
  }
  scenes.sort((a, b) => collator().compare(a.name, b.name));
  return { scenes };
}

/**
 * The playlists this GM may work, and what is coming out of the speakers.
 *
 * Deliberately not the sounds. `playlist.sounds` is the world's whole music
 * library and belongs in a listing the tablet asks for (see commandSounds); what
 * every tablet needs at all times is which playlists exist and which tracks are
 * up, and that is bounded by how much can physically be playing at once.
 * @returns {{playlists: object[], volume: object}}
 */
function buildAudio() {
  const playlists = [];
  for ( const playlist of game.playlists?.contents ?? [] ) {
    if ( playlists.length >= MAX_PLAYLISTS ) break;
    if ( !canControlPlaylist(playlist) ) continue;

    const now = [];
    for ( const sound of playlist.sounds ) {
      if ( now.length >= MAX_PLAYING ) break;
      if ( !sound.playing ) continue;
      now.push({ id: sound.id, name: boundedString(sound.name, "(bez nazwy)", MAX_NAME), volume: alpha(sound.volume) });
    }

    playlists.push({
      id: playlist.id,
      name: boundedString(playlist.name, "(bez nazwy)", MAX_NAME),
      // Playlist#prepareDerivedData recomputes this from the sounds on every
      // prepare (client/documents/playlist.mjs:80-82), so it is the live answer
      // rather than the stored field — which is exactly what survives a reload.
      ...(playlist.playing ? { playing: true } : {}),
      // How the playlist behaves when told to play, so the tablet can say
      // "soundboard" instead of offering a ▶ that would do nothing.
      mode: Number(playlist.mode ?? 0),
      channel: String(playlist.channel ?? "music"),
      count: playlist.sounds?.size ?? 0,
      // The stored fade, in ms. Absent means none — the field is `positive: true`
      // (common/documents/playlist.mjs:51) so it is null rather than 0 when unset.
      ...(playlist.fade ? { fade: Number(playlist.fade) } : {}),
      ...(now.length ? { now } : {})
    });
  }
  playlists.sort((a, b) => collator().compare(a.name, b.name));

  const volume = {};
  for ( const [channel, setting] of Object.entries(VOLUME_SETTINGS) ) {
    try {
      volume[channel] = alpha(game.settings.get("core", setting));
    } catch ( err ) {
      // A core setting that is somehow not registered must not take the push down.
      console.warn(`${MODULE_ID} | could not read core.${setting}`, err);
    }
  }
  return { playlists, volume };
}


export { SCENE_FIELDS, TOKEN_FIELDS, absoluteImage, alpha, buildAudio, buildScenes, invalidate, plainText, slice, slices, spacedText };
