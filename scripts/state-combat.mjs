import { MODULE_ID, boundedString } from "./boards.mjs";
import { MAX_COMBATANTS, MAX_CONDITIONS, MAX_NAME } from "./constants.mjs";
import { absoluteImage } from "./state-slices.mjs";
import { canControlCombat } from "./commands.mjs";

/* -------------------------------------------- */
/*  Combat                                      */
/* -------------------------------------------- */

/*
 * Hit points, without knowing the system.
 *
 * This world runs stonetop and mythicbastionland; the next one will run something
 * else. So nothing below names a data path, and the console reads exactly what
 * Foundry itself reads when it draws the bar under a token:
 *
 *   TokenDocument#getBarAttribute(bar) resolves the token's configured attribute
 *   against actor.system and answers `{type, attribute, value, max, editable}`, or
 *   null when the path leads nowhere (client/documents/token.mjs:548-581). The bars
 *   are not guesses either — bar1/bar2 default to the system manifest's own
 *   `primaryTokenAttribute`/`secondaryTokenAttribute` (common/documents/token.mjs:
 *   81-88), which is the system telling Foundry where its hit points are.
 *
 * Three candidates are tried in order and the first that resolves wins:
 *
 *  1. The combat tracker's configured resource, when the GM set one. It is the
 *     only path anybody explicitly chose *for this list*, so it outranks the rest.
 *     Read through getBarAttribute rather than through Combatant#resource, which
 *     collapses a legitimate 0 to null (client/documents/combatant.mjs:181) — a
 *     character on exactly zero hit points is the one the tablet most needs to show.
 *  2. bar1, then 3. bar2.
 *
 * When none of them resolves the combatant is published with no `hp` at all and
 * the tablet shows a name and nothing else — which is the whole point. A wrong
 * number on a tablet is worse than no number: the GM would act on it.
 */

/**
 * Read one attribute through Foundry's own bar resolver, or null.
 *
 * Never throws. `getBarAttribute` walks a system DataModel to work out whether the
 * field is writable, and a path that means nothing to this system is a perfectly
 * ordinary thing for a stored setting to contain.
 * @param {TokenDocument|PrototypeToken} token
 * @param {string} bar          "bar1"/"bar2", or "" when using `alternative`.
 * @param {string} [alternative]  An explicit attribute path to resolve instead.
 * @returns {{attribute: string, type: string, value: number, max: number|null, editable: boolean}|null}
 */
function readBar(token, bar, alternative) {
  let found;
  try {
    // The two-argument form is Foundry's own way of asking about a path that is
    // not either bar (client/applications/sheets/token/token-config.mjs:130).
    found = alternative ? token.getBarAttribute("", { alternative }) : token.getBarAttribute(bar);
  } catch ( err ) {
    console.warn(`${MODULE_ID} | could not read ${alternative || bar} on a combatant`, err);
    return null;
  }
  if ( !found || !Number.isFinite(Number(found.value)) ) return null;
  const isBar = found.type === "bar";
  const max = isBar && Number.isFinite(Number(found.max)) ? Number(found.max) : null;
  return {
    attribute: found.attribute,
    type: found.type,
    value: Number(found.value),
    max,
    // A bar whose max is zero or missing is not a bar this console will write to:
    // modifyTokenAttribute clamps a bar update to [0, max] (client/documents/
    // actor.mjs:422), so on such a bar every damage and every heal would land on 0
    // and the tablet would report a success that silenced the character instead.
    editable: !!found.editable && (!isBar || (max > 0))
  };
}

/**
 * What this combatant has, and whether it can be changed from here.
 * @param {Combat} combat
 * @param {Combatant} combatant
 * @returns {object|null}
 */
function readVitals(combat, combatant) {
  const actor = combatant?.actor;
  if ( !actor ) return null;
  // A combatant need not be on the canvas. getBarAttribute is copied onto
  // PrototypeToken (client/client.mjs:189), so the actor's prototype token answers
  // the same question for one that is not.
  const token = combatant.token ?? actor.prototypeToken ?? null;
  if ( typeof token?.getBarAttribute !== "function" ) return null;

  // Combat#settings is game.settings.get("core", "combatTrackerConfig")
  // (client/documents/collections/combat-encounters.mjs:28), which throws when the
  // setting is somehow not registered — and a throw here would take the whole
  // state push down, exactly as an unregistered volume setting would in buildAudio.
  let resource = "";
  try {
    resource = boundedString(combat?.settings?.resource, "", MAX_NAME).trim();
  } catch ( err ) {
    console.warn(`${MODULE_ID} | could not read the combat tracker's resource setting`, err);
  }
  if ( resource ) {
    const found = readBar(token, "", resource);
    if ( found ) return found;
  }
  for ( const bar of ["bar1", "bar2"] ) {
    const found = readBar(token, bar);
    if ( found ) return found;
  }
  return null;
}

/**
 * The status effects this world offers, as a plain iterable — never indexed by a
 * key that came from outside.
 *
 * CONFIG.statusEffects is a Proxy over an array that also answers to each entry's
 * id (client/config.mjs:1686-1734), which means `CONFIG.statusEffects[x]` for a
 * hostile `x` of "constructor" hands back Array itself. Nothing here indexes it:
 * a requested id is matched by scanning, so an id that names no status finds none.
 *
 * foundry.utils.iterateValues arrived in v14 together with that Proxy (the Token
 * HUD switched to it at the same time, client/applications/hud/token-hud.mjs:96).
 * The manifest still declares v13, where it does not exist and CONFIG.statusEffects
 * is a plain array: calling it there threw inside the try below, the catalogue came
 * back empty, and every condition toggle was refused as unknown. Object.values is
 * the v13 equivalent and is only reached when the helper is missing.
 * @returns {object[]}
 */
function statusCatalogue() {
  const out = [];
  try {
    const source = CONFIG.statusEffects ?? [];
    const values = (typeof foundry.utils.iterateValues === "function")
      ? foundry.utils.iterateValues(source)
      : Object.values(source);
    for ( const status of values ) {
      // `length` rides along in that iteration; a real entry always has an id.
      if ( status?.id ) out.push(status);
    }
  } catch ( err ) {
    console.warn(`${MODULE_ID} | could not read CONFIG.statusEffects`, err);
  }
  return out;
}

/**
 * Would Foundry itself offer this status on this actor? The same two tests the
 * Token HUD makes (client/applications/hud/token-hud.mjs:96-99), so a system that
 * hides a status from the HUD hides it from the tablet too.
 * @param {object} status
 * @param {Actor|null} actor
 * @returns {boolean}
 */
function offersStatus(status, actor) {
  if ( status?.hud === false ) return false;
  return status?.hud?.actorTypes?.includes(actor?.type) !== false;
}

/**
 * A status effect's label in the language in use. The config carries a
 * localization key ("EFFECT.StatusProne"), which is what ActiveEffect.fromStatusEffect
 * localizes when it builds the effect (client/documents/active-effect.mjs:131).
 * @param {object} status
 * @returns {string}
 */
function statusLabel(status) {
  const raw = status?.name ?? status?.label ?? status?.id ?? "";
  return boundedString(game.i18n?.localize?.(raw) ?? raw, "", MAX_NAME);
}

/**
 * The conditions currently on a combatant, as `{id, name}`.
 *
 * Both halves are published on purpose: the name is what the row shows, and the id
 * is what lets the toggle sheet mark a fetched catalogue live — the same split the
 * audio panel uses, where the track list is fetched once but "is it playing" comes
 * from the broadcast every time.
 * @param {Actor|null} actor
 * @returns {{id: string, name: string}[]}
 */
function readConditions(actor) {
  const statuses = actor?.statuses;
  if ( !statuses?.size ) return [];
  const catalogue = statusCatalogue();
  const out = [];
  for ( const id of statuses ) {
    if ( out.length >= MAX_CONDITIONS ) break;
    const status = catalogue.find(s => s.id === id);
    // A status with no config entry is one a module applied and never declared.
    // It is still on the actor, so it is still shown — under its own id.
    out.push({ id: boundedString(id, "", MAX_NAME), name: statusLabel(status) || boundedString(id, "", MAX_NAME) });
  }
  return out;
}

/**
 * The id of the encounter the combat slice was last built from (null for none),
 * so a tracker render can tell whether `game.combat` moved. `undefined` until the
 * first build, which makes the first render after load always republish.
 * @type {string|null|undefined}
 */
let publishedCombatId;

/**
 * The encounter this console is willing to talk about, or null.
 *
 * `game.combat` is the tracker's *viewed* encounter, falling back to the active one
 * when there is no sidebar (client/game.mjs:1692-1696) — i.e. the fight the GM is
 * actually looking at, which is the same thing buildScenes means by `viewed`. It
 * reads `ui.combat` and `game.scenes.current`, both of which can be absent in a tab
 * with no canvas, so the read is guarded exactly as buildScenes guards its own.
 * @returns {Combat|null}
 */
function currentCombat() {
  try {
    return game.combat ?? null;
  } catch ( err ) {
    console.warn(`${MODULE_ID} | could not read the current encounter`, err);
    return null;
  }
}

/**
 * Is this actor in the encounter being published? Used to keep the hooks that fire
 * for the whole world from republishing on someone else's business.
 * @param {Actor|null} actor
 * @returns {boolean}
 */
function affectsCombat(actor) {
  if ( !actor ) return false;
  const combat = currentCombat();
  if ( !combat ) return false;
  try {
    // Identity first, id second: an unlinked token's actor is a synthetic document,
    // and two tokens of the same base actor share an id. Matching by id therefore
    // over-invalidates rather than missing one, which is the right way round.
    return combat.combatants.some(c => (c.actor === actor) || (c.actor?.id === actor.id));
  } catch {
    return false;
  }
}

/**
 * The actor whose conditions an ActiveEffect can change, or null.
 *
 * An effect's parent is not always an Actor. `allApplicableEffects()` yields the
 * transferred effects of the actor's owned Items alongside the actor's own
 * (client/documents/actor.mjs:310-318), and it is that generator the loop filling
 * `Actor#statuses` walks (client/documents/actor.mjs:247-261) — so an effect
 * parented to an Item is on the actor's condition list just as much as one
 * parented to the actor, and asking `affectsCombat(effect.parent)` about the Item
 * answered "no" for every one of them. That is a stale row on the tablet, and a
 * combatant still shown alive after the effect that marked them defeated arrived
 * on an item (`Combatant#isDefeated` reads `actor.statuses`,
 * client/documents/combatant.mjs:124-126).
 *
 * One level, not a walk to the root: an effect lives on an Actor or on an Item,
 * and an Item lives on an Actor or in the world sidebar. A world item's effects
 * are on nobody, which is what the null is.
 * @param {ActiveEffect|null} effect
 * @returns {Actor|null}
 */
function effectActor(effect) {
  const parent = effect?.parent;
  if ( !parent ) return null;
  return (parent.documentName === "Item") ? (parent.parent ?? null) : parent;
}

/**
 * The turn order, who is up, and what each combatant has left.
 *
 * Absent entirely when there is no encounter this GM may run — the key is simply
 * not in the state, and the tablet hides its combat button rather than showing an
 * empty tracker. Same rule as everywhere else here: publish what is true, omit what
 * is not, and never publish a `false`.
 *
 * A hidden combatant follows the chat feed's rule (see "WHO MAY SEE IT" below): the
 * broadcast reaches a viewer lying face-up in front of the players, so it carries
 * only a stub — the id, the hidden mark and whether it is up — and none of the name,
 * image, initiative, hit points or conditions. The GM's own device gets the full
 * row by asking (`!combat`), which the relay refuses to a viewer.
 * @param {boolean} [secrets]  Include hidden combatants in full. Never for the broadcast.
 * @returns {{combat?: object}}
 */
function buildCombat(secrets = false) {
  const combat = currentCombat();
  publishedCombatId = combat?.id ?? null;
  if ( !canControlCombat(combat) ) return {};

  const turns = [];
  // `turns` is the ordered list Combat#setupTurns builds during data preparation
  // (client/documents/combat.mjs:148, 488-510) — the same order the sidebar shows,
  // including whatever the system did to it.
  for ( const [index, combatant] of (combat.turns ?? []).entries() ) {
    if ( turns.length >= MAX_COMBATANTS ) break;
    if ( combatant.hidden && !secrets ) {
      turns.push({ id: combatant.id, hidden: true, ...((index === combat.turn) ? { active: true } : {}) });
      continue;
    }
    const vitals = readVitals(combat, combatant);
    const conditions = readConditions(combatant.actor);
    const img = combatant.img ? absoluteImage(combatant.img) : "";
    turns.push({
      id: combatant.id,
      name: boundedString(combatant.name, "(bez nazwy)", MAX_NAME),
      // Whose turn it is, marked on the row rather than left to the tablet to work
      // out from an index: `turn` is nullable (common/documents/combat.mjs:63) and
      // "nobody's turn" is a real state a tracker can be in.
      ...((index === combat.turn) ? { active: true } : {}),
      ...(Number.isFinite(combatant.initiative) ? { init: combatant.initiative } : {}),
      ...(combatant.hidden ? { hidden: true } : {}),
      // isDefeated, not the raw flag: it also covers the actor carrying the
      // system's DEFEATED status (client/documents/combatant.mjs:124-126).
      ...(combatant.isDefeated ? { defeated: true } : {}),
      // Same rule as a scene thumbnail: a data: image would be kilobytes on a row
      // that is republished every single turn.
      ...((img && !img.startsWith("data:")) ? { img } : {}),
      ...(vitals
        ? { hp: {
          value: vitals.value,
          ...((vitals.max !== null) ? { max: vitals.max } : {}),
          // Present only when this console would actually write it. A tablet that
          // sees no `edit` shows the numbers and no buttons, which is the honest
          // rendering of "this system exposes it but not for writing".
          ...(vitals.editable ? { edit: true } : {})
        } }
        : {}),
      ...(conditions.length ? { cond: conditions } : {})
    });
  }

  return {
    combat: {
      id: combat.id,
      name: boundedString(combat.name, "", MAX_NAME),
      round: Number(combat.round ?? 0),
      // Null is meaningful here — see the `active` mark above.
      turn: Number.isInteger(combat.turn) ? combat.turn : null,
      ...(combat.started ? { started: true } : {}),
      turns
    }
  };
}


export { affectsCombat, buildCombat, currentCombat, effectActor, offersStatus, publishedCombatId, readVitals, statusCatalogue, statusLabel };
