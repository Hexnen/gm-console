/** How long to keep watching chat after a macro runs, for its output. */
const CAPTURE_MS = 300;

/**
 * The longest one run may keep watching chat while its macro has not settled.
 *
 * A capture is released when Macro#execute settles, and some never do: the classic
 * `new Promise(resolve => new Dialog({buttons: {ok: {callback: resolve}}}).render(true))`
 * never resolves when the GM closes the dialog with its X. Such a run used to stay
 * in `captures` for the life of the tab, and every later run then had two candidates
 * for every message and every chat error, so a failing chat macro was reported to
 * the tablet as a success ("wynik nieznany") from then on. Five minutes is the
 * relay's PENDING_TTL_MS: past it nobody is waiting for this run's answer anyway.
 */
const CAPTURE_MAX_MS = 5 * 60 * 1000;

/**
 * Separates a macro id from the parameter values packed behind it — see unpackFire
 * for why they travel there. A Foundry document id is 16 characters drawn from
 * [A-Za-z0-9] (common/utils/helpers.mjs:1252-1262), so this can never occur inside
 * a real one and the split is unambiguous.
 */
const PARAM_SEPARATOR = "?";

/** Ceiling on one packed fire payload, so a hostile frame cannot be parsed at length. */
const MAX_FIRE_PAYLOAD = 4096;

/**
 * Marks a `fire` frame that is not a macro request at all but an instruction to
 * the console — starring a macro, activating a scene, working the music.
 *
 * It rides the fire channel because that is the only tablet→GM route the relay
 * forwards structure on: /api/layout is rebuilt as `{groups}` and nothing else
 * (relay/server.mjs, the POST /api/layout handler), while /api/fire forwards
 * `macroId` verbatim. A Foundry document id is 16 characters of [A-Za-z0-9]
 * (common/utils/helpers.mjs:1252-1262), so a leading "!" can never begin a real
 * one and the two kinds of frame can never be confused for each other. The
 * request/response plumbing, the auth and the action log all come for free.
 *
 * THE CONVENTION, in full, so the next feature extends it rather than inventing
 * a second one:
 *
 *   macroId = "!" + <name> + PARAM_SEPARATOR + JSON.stringify(<payload object>)
 *
 * One name, one JSON object, and the payload is optional — "!stop" with nothing
 * behind it is a legal frame. unpackFire splits it; a tail that will not parse is
 * `damaged` and the command is refused rather than run with defaults. Every
 * command is answered on the ordinary /api/result channel with the same
 * `{ok, macro, text}` shape a macro run reports, so the tablet's existing toast,
 * latency and haptics all work on a scene change with no special case; `macro`
 * carries whatever the command acted on (the scene's name, the playlist's), since
 * that is the field the page already prints. A command that has something to
 * *return* — only `!sounds` today — puts it in an extra field on that same frame,
 * which reaches the asking device alone (relay/server.mjs, the POST /api/result
 * handler routes by the waiting device's token).
 *
 * Nothing here is a macro: no command reaches Macro#execute, and a command frame
 * comes out of unpackFire with an empty macroId precisely so it cannot.
 */
const COMMAND_PREFIX = "!";

/** Longest command name accepted, so a hostile frame cannot be matched at length. */
const MAX_COMMAND = 16;

/**
 * Caps on the scene and audio panel, in the same spirit as the board caps in
 * boards.mjs: everything published goes to every paired tablet on every change,
 * and everything accepted arrives from a device that is a credential rather than
 * a peer. A world with four hundred scenes is a world whose console lists the
 * first hundred, not one that pushes a megabyte every time the music changes.
 */
const MAX_SCENES = 120;
const MAX_PLAYLISTS = 120;
/** Sounds returned by one `!sounds` listing — sent to the asking device only. */
const MAX_SOUNDS = 300;
/**
 * Sounds published per playlist in the broadcast state. Only the ones actually
 * playing are published at all (see buildAudio), and a playlist in SIMULTANEOUS
 * mode can legitimately have a handful going at once; anything beyond that is a
 * runaway, not a soundscape.
 */
const MAX_PLAYING = 12;
/** A fade longer than this is a mistake, and PlaylistSound caps it at half the track anyway. */
const MAX_FADE_MS = 60000;
/** Document names are published for display; a playlist may be titled at length. */
const MAX_NAME = 80;

/**
 * Combatants published per encounter.
 *
 * The combat slice is republished on every turn, so it is the one slice whose size
 * is paid for again and again — the reason it carries a name, a number and two
 * short lists per row and nothing else. A fight with fifty rows is already past
 * what anyone runs off a tablet; beyond that the console shows the first fifty
 * rather than pushing a novel to every paired device six times a round.
 */
const MAX_COMBATANTS = 50;
/** Conditions shown on one combatant's row. Anything past this is a stack, not a state. */
const MAX_CONDITIONS = 12;
/** Conditions offered in one `!conds` listing — sent to the asking device only. */
const MAX_CONDITION_LIST = 80;
/**
 * Ceiling on one damage or healing step. Not a rules bound — a system may well
 * deal four figures — but a finite one means no single tap can write an absurd
 * number, and Actor#modifyTokenAttribute clamps a bar to [0, max] anyway
 * (client/documents/actor.mjs:422).
 */
const MAX_HP_DELTA = 100000;

/*
 * The chat feed.
 *
 * Chat is the highest-frequency thing in a Foundry world by a wide margin, and the
 * relay stores one snapshot and replaces it outright (relay/server.mjs, the POST
 * /api/state handler) — so every one of these caps is paid on every push, and the
 * push rate matters more than any of them. See buildFeed for what travels and
 * scheduleFeedPush for how often.
 */
/**
 * Entries published, newest kept. Enough that a GM who picks the tablet up after a
 * minute of dice sees what they missed; small enough that the slice stays a couple
 * of kilobytes rather than the world's whole chat log.
 */
const MAX_FEED = 30;
/** Characters of one message's text. A tablet row shows one line; this is the line. */
const MAX_FEED_TEXT = 160;
/** Characters of a roll's flavour (its label) and of a printed formula. */
const MAX_FEED_FLAVOR = 80;
const MAX_FEED_FORMULA = 60;
/** Rolls carried per message. A system that attaches six is describing, not rolling. */
const MAX_FEED_ROLLS = 4;
/** Dice terms carried per roll, and results carried per term. */
const MAX_FEED_DICE = 6;
/**
 * Individual die results per term. A 100d6 pool is a real thing in some systems and
 * its total is the useful part; a hundred numbers on a tablet row is not.
 */
const MAX_FEED_RESULTS = 20;

/**
 * The global volume settings this console is willing to touch, by audio channel.
 *
 * Two of the three CONST.AUDIO_CHANNELS, on purpose. `interface` is dice clatter
 * and UI clicks on whichever machine is looking — never a thing a GM reaches for
 * mid-session — and "expose what is useful" is worth more than symmetry.
 *
 * All three are registered scope: "client" (client/audio/helper.mjs:293-320), so
 * these move the volume in *this* browser tab and nowhere else. At a table that
 * is exactly right, because the GM's machine is the one wired to the speakers;
 * over a remote game it is not, and the tablet says so rather than implying it
 * turned the music down for the players.
 */
const VOLUME_SETTINGS = {
  music: "globalPlaylistVolume",
  environment: "globalAmbientVolume"
};


export { CAPTURE_MAX_MS, CAPTURE_MS, COMMAND_PREFIX, MAX_COMBATANTS, MAX_COMMAND, MAX_CONDITIONS, MAX_CONDITION_LIST, MAX_FADE_MS, MAX_FEED, MAX_FEED_DICE, MAX_FEED_FLAVOR, MAX_FEED_FORMULA, MAX_FEED_RESULTS, MAX_FEED_ROLLS, MAX_FEED_TEXT, MAX_FIRE_PAYLOAD, MAX_HP_DELTA, MAX_NAME, MAX_PLAYING, MAX_PLAYLISTS, MAX_SCENES, MAX_SOUNDS, PARAM_SEPARATOR, VOLUME_SETTINGS };
