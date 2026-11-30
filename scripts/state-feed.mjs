import { MAX_MACRO_ID, MODULE_ID, boundedString } from "./boards.mjs";
import { MAX_FEED, MAX_FEED_DICE, MAX_FEED_FLAVOR, MAX_FEED_FORMULA, MAX_FEED_RESULTS, MAX_FEED_ROLLS, MAX_FEED_TEXT, MAX_NAME } from "./constants.mjs";
import { plainText, spacedText } from "./state-slices.mjs";

/* -------------------------------------------- */
/*  Chat feed                                   */
/* -------------------------------------------- */

/*
 * What the table just did, on the tablet.
 *
 * Three questions had to be answered before a single byte of chat could travel,
 * and none of them has a comfortable answer:
 *
 * 1. HOW IT TRAVELS. In the broadcast state, which is the expensive place — and
 *    it is there because it is the only place. The relay has exactly one GM→every
 *    tablet route, `state`, and it stores one snapshot and replaces it outright
 *    (relay/server.mjs, the POST /api/state handler). The other route, a `result`
 *    frame, reaches the one device that asked and no other, and a `viewer` device
 *    cannot ask at all: ROLE_CAPS grants it "connect" and nothing else, so it may
 *    not POST /api/fire. A feed that a tablet had to pull would therefore be a
 *    feed the one tablet lying on the table — the second screen this feature
 *    exists for — could never see. So it rides the snapshot.
 *
 *    What that costs is real and is paid in scheduleFeedPush rather than here: a
 *    chat message cannot make the snapshot smaller, so it is made rarer instead.
 *
 * 2. WHAT A MESSAGE IS, ONCE IT IS SAFE. Chat content is arbitrary HTML written
 *    by players and modules — the console's oldest hostile input. It leaves this
 *    file as text, through the same inert DOMParser the macro toasts use, and the
 *    page renders every field with textContent. Nothing published from here is
 *    ever markup, a URL or an image path, so there is nothing for the page to
 *    parse and nothing for it to fetch.
 *
 *    Rolls would be poorly served by that alone — "Atak: 17" is most of what a GM
 *    needs but not the part they argue about — so a roll travels as *numbers*:
 *    its total, its formula, and each die's individual results with the dropped
 *    ones kept apart. Numbers cannot be markup, which is what makes carrying
 *    structure here cheaper and safer than carrying Foundry's rendered dice HTML.
 *
 * 3. WHO MAY SEE IT. The broadcast reaches every paired tablet at once, including
 *    a viewer sitting face-up in front of the players, and the relay has no way to
 *    send one device a different snapshot. So the broadcast carries only what the
 *    whole table may read: a whispered or blind message becomes a stub with an id
 *    and a time and nothing else — not its author, not its target, not a total.
 *    The GM's own device gets the rest by *asking* (`!feed`), which is the
 *    `!sounds` shape and, more to the point, the shape the relay already polices:
 *    a viewer's request for it is refused two layers below this file. The page's
 *    idea of its own role decides nothing here, and never did.
 */

/**
 * Message styles worth naming on a row, by CHAT_MESSAGE_STYLES
 * (common/constants.mjs:224-247). OTHER is 0 and is left unnamed — it is most of
 * what a system posts, and a `kind` on every entry would be weight for nothing.
 */
const FEED_KINDS = { 1: "ooc", 2: "ic", 3: "emote" };

/**
 * Is this message private to somebody?
 *
 * Deliberately a property of the message rather than of the reader. The obvious
 * test, `isContentVisible`, is useless here: it answers "may *I* see this", and
 * this code only ever runs in a GM's tab, where the answer is yes to everything
 * (client/documents/chat-message.mjs:70-82). The question the broadcast has to ask
 * is "may a tablet on the table show this to the players", and that is: was it
 * whispered to anyone at all, or rolled blind.
 *
 * A whisper between two players is as private as one to the GM, so the test is
 * `whisper.length` and not "does it name a GM" — this errs shut. `blind` is the
 * other half: a blind roll is one whose result the players are not to see
 * (client/documents/chat-message.mjs:142-171 sets both from the roll mode).
 * @param {ChatMessage} message
 * @returns {boolean}
 */
function isSecretMessage(message) {
  if ( message?.blind ) return true;
  const whisper = message?.whisper;
  return Array.isArray(whisper) ? (whisper.length > 0) : !!whisper;
}

/**
 * When a message happened, or 0.
 *
 * `timestamp` is nullable with no initial value (common/documents/chat-message.mjs:
 * 50), so a message created without one falls back to the stats block Foundry puts
 * on every document, and to nothing at all after that — the row shows no time
 * rather than a confident 1970.
 * @param {ChatMessage} message
 * @returns {number}
 */
function feedTime(message) {
  for ( const stamp of [message?.timestamp, message?._stats?.createdTime] ) {
    const at = Number(stamp);
    if ( Number.isFinite(at) && (at > 0) ) return at;
  }
  return 0;
}

/**
 * Who a row is attributed to.
 *
 * ChatMessage#alias is Foundry's own answer — the token's name for an in-character
 * line, the user's for an out-of-character one (client/documents/chat-message.mjs:
 * 46-51) — so the tablet says what the sidebar says. It reaches for the speaker's
 * Actor on the way, which is a lookup that can fail in a world mid-migration, so
 * the fallback is the two fields that are on the message itself.
 * @param {ChatMessage} message
 * @returns {string}
 */
function feedWho(message) {
  try {
    return boundedString(message.alias, "", MAX_NAME);
  } catch ( err ) {
    console.warn(`${MODULE_ID} | could not read a chat message's speaker`, err);
    return boundedString(message?.speaker?.alias || message?.author?.name, "", MAX_NAME);
  }
}

/**
 * One roll, as numbers only.
 *
 * `dice` is Foundry's own flattening of every DiceTerm in the expression, including
 * the ones nested inside pools and parentheticals (client/dice/roll.mjs:158-165), so
 * a system's compound formula still yields its individual dice. `denomination` is
 * the one label that works for all of them — "d20" for a Die (client/dice/terms/
 * die.mjs:51-53), "c" for a Coin, "f" for Fate (client/dice/terms/dice.mjs:171-173).
 *
 * `active === false` is what Foundry itself strikes through on a die: dropped by a
 * keep-highest, rerolled, exploded away (client/dice/_types.mjs, DiceTermResult).
 * Those travel in their own list rather than mixed in, because "18, 4 — kept 18" and
 * "18, 4" are different rolls and the tablet must not have to guess which it has.
 * @param {Roll} roll
 * @returns {object|null}
 */
function feedRoll(roll) {
  const total = Number(roll?.total);
  const dice = [];
  for ( const term of roll?.dice ?? [] ) {
    if ( dice.length >= MAX_FEED_DICE ) break;
    const kept = [];
    const drop = [];
    for ( const result of term?.results ?? [] ) {
      if ( (kept.length + drop.length) >= MAX_FEED_RESULTS ) break;
      const value = Number(result?.result);
      if ( !Number.isFinite(value) ) continue;
      (result.active === false ? drop : kept).push(value);
    }
    if ( !kept.length && !drop.length ) continue;
    dice.push({
      die: boundedString(term.denomination, "", 8),
      kept,
      ...(drop.length ? { drop } : {})
    });
  }

  // A roll with neither a total nor a die is a roll that never evaluated. Publishing
  // it would put a confident "0" on the tablet for something nobody rolled.
  if ( !Number.isFinite(total) && !dice.length ) return null;
  return {
    ...(Number.isFinite(total) ? { total } : {}),
    // The expression as Foundry standardises it. Bounded like everything else: a
    // formula built by a macro can be as long as the macro cares to make it.
    formula: boundedString(roll?.formula, "", MAX_FEED_FORMULA),
    ...(dice.length ? { dice } : {})
  };
}

/**
 * Is this text simply Foundry's own rendering of the rolls beside it?
 *
 * A roll message's `content` is the dice template — the formula, the total and every
 * die — because that is what Roll#toMessage puts there, while a label the user typed
 * goes in `flavor` (client/dice/roll.mjs, toMessage). So on the commonest message in
 * a fight the content repeats, in prose, the numbers `rolls` already carries
 * exactly: publishing it would put "1d20 + 5 17 12 4" under a large 17 and pay for
 * it on every push.
 *
 * Recognised rather than assumed. The content is dropped only when it is the
 * rendering *of these rolls*, which is the case precisely when every one of their
 * totals appears in it. A module or a GM who whispers a sentence next to a roll
 * keeps the sentence — which is the case that matters, because that is a message
 * whose words are the point.
 *
 * "Appears in it" has to mean *as a number*. A substring test made a total of 5
 * match the 5 in "15 obrażeń", so a one-line description beside any single-digit
 * roll — and there is no commoner roll in a fight than a d6 for damage — was read
 * as Foundry's own dice template and thrown away. The digits are therefore
 * compared against the text's numbers rather than against its characters: exactly
 * the difference between "the total is written here" and "that digit occurs
 * somewhere".
 * @param {string} text     The *whole* content, not the bounded version of it: a
 *                          long dice render whose total sits past the cut would
 *                          otherwise fail this test and be published as the noise
 *                          the test exists to remove.
 * @param {object[]} rolls  As built by feedRoll.
 * @returns {boolean}
 */
function isRollRendering(text, rolls) {
  if ( !text || !rolls.length ) return false;
  // A leading minus is part of the number: a total of -2 is rendered "-2", and
  // reading that as a 2 would match the 2 in "1d20 - 2" on any roll at all.
  const numbers = new Set(text.match(/-?\d+(?:\.\d+)?/g) ?? []);
  return rolls.every(roll => (roll.total !== undefined) && numbers.has(String(roll.total)));
}

/**
 * One message, as the feed carries it.
 * @param {ChatMessage} message
 * @param {boolean} secrets  Whether private content may be included — true only for
 *                           the `!feed` answer, which reaches one device.
 * @returns {object}
 */
function feedEntry(message, secrets) {
  const id = boundedString(message?.id, "", MAX_MACRO_ID);
  const at = feedTime(message);

  // The stub. It says that the table's chat moved and when, so the feed does not
  // silently skip a beat, and it says nothing else at all — no author, no target,
  // no total, not even whether it was a roll. `secret` is what the page draws a
  // padlock on, and what the GM's own device replaces by asking.
  if ( !secrets && isSecretMessage(message) ) return { id, at, secret: true };

  const rolls = [];
  for ( const roll of message?.rolls ?? [] ) {
    if ( rolls.length >= MAX_FEED_ROLLS ) break;
    let built = null;
    try {
      built = feedRoll(roll);
    } catch ( err ) {
      // A Roll that will not describe itself — a module's own subclass mid-upgrade —
      // costs its numbers, never the message and never the push.
      console.warn(`${MODULE_ID} | could not read a roll for the feed`, err);
    }
    if ( built ) rolls.push(built);
  }

  // Both stripped to text by the same parser a macro's output goes through. The
  // flavour is the roll's label ("Atak mieczem") and is the more useful of the two
  // on a dice message, where the content is Foundry's rendered dice tooltip.
  //
  // Whole first, bounded second, and the roll-rendering test is asked about the
  // whole. A dice template puts the total at the end, past every die of every term,
  // so on a roll of any size MAX_FEED_TEXT cuts it off — and a test that cannot see
  // the total answers "this is not a rendering of these rolls" for the one thing it
  // was written to recognise. The bounded string is what gets published either way.
  const text = boundedString(plainText(message?.content), "", MAX_FEED_TEXT);
  const flavor = boundedString(plainText(message?.flavor), "", MAX_FEED_FLAVOR);
  const kind = FEED_KINDS[Number(message?.style)];

  return {
    id,
    at,
    who: feedWho(message),
    // Every one of these is absent when empty, the same rule the rest of the state
    // follows: an entry is a row on a list that is republished constantly, and an
    // empty string on each of four fields is four bytes times thirty times every
    // push.
    ...((text && !isRollRendering(spacedText(message?.content), rolls)) ? { text } : {}),
    ...(flavor ? { flavor } : {}),
    ...(kind ? { kind } : {}),
    ...(rolls.length ? { rolls } : {}),
    // Marked so a private message the GM revealed on their own device still reads as
    // private — it is on screen at a table, and "this one is not for everyone" has to
    // survive being shown.
    ...(secrets && isSecretMessage(message) ? { secret: true } : {})
  };
}

/**
 * The recent chat.
 *
 * Rebuilt from game.messages every time rather than accumulated in a ring of our
 * own, which is the same choice the audio and combat slices make and pays the same
 * way: an edit and a deletion need no bookkeeping because there is none to keep, and
 * the feed is correct after the GM reloads their tab without anything being
 * remembered across it. It also means a tablet that was not watching still gets the
 * history — the state it receives on connect is built from the world, not from what
 * this tab happened to see.
 *
 * The tail is taken in the collection's own order, never re-sorted: that is the
 * order Foundry's own log walks (client/applications/sidebar/tabs/chat.mjs:291-307),
 * and two messages a millisecond apart must not swap places between the GM's screen
 * and the tablet.
 * @param {boolean} [secrets]  Include private content. Never for the broadcast.
 * @returns {{feed: object[]}}
 */
function buildFeed(secrets = false) {
  const feed = [];
  for ( const message of (game.messages?.contents ?? []).slice(-MAX_FEED) ) {
    try {
      feed.push(feedEntry(message, secrets));
    } catch ( err ) {
      // One unreadable message must not cost the tablet its board, its scenes and
      // its encounter — they all travel in the same frame as this.
      console.warn(`${MODULE_ID} | could not read a chat message for the feed`, err);
    }
  }
  return { feed };
}


export { buildFeed };
