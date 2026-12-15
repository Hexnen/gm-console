// Bughunt 6 GC-2: a macro run whose Macro#execute never settles (a Dialog closed with its X) must not stay
// in the chat capture for the life of the tab. It used to, and every later run then had two candidates for
// every chat message it posted, so the tablet got "wynik nieznany (kilka makr naraz)" instead of the roll.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { install } from "./fake-foundry.mjs";

install(null, { settings: {
  "gm-console.enabled": true, "gm-console.relayUrl": "http://relay.test", "gm-console.token": "t", "gm-console.debug": false
} });

// Hooks with on/off/onError semantics close enough to Foundry's (client/helpers/hooks.mjs:182-187).
const hooks = new Map();
let hookId = 0;
globalThis.Hooks = {
  on(name, fn) { const id = ++hookId; (hooks.get(name) ?? hooks.set(name, new Map()).get(name)).set(id, fn); return id; },
  off(name, id) { hooks.get(name)?.delete(id); },
  callAll(name, ...args) { for ( const fn of [...(hooks.get(name)?.values() ?? [])] ) fn(...args); },
  onError(location, error) { this.callAll("error", location, error); }
};
globalThis.DOMParser = class { parseFromString(s) { return { body: { textContent: String(s) } }; } };
globalThis.ui = { notifications: { error() {}, warn() {}, info() {} } };
globalThis.window = { location: { origin: "http://foundry.test" } };

const posted = [];
globalThis.fetch = async (url, init = {}) => {
  if ( String(url).includes("/api/result") ) posted.push(JSON.parse(init.body));
  return { ok: true, status: 200, headers: { get: () => null }, text: async () => "", json: async () => ({}) };
};

const macros = new Map();
game.user = { id: "gm", name: "GM", isGM: true, getFlag: () => undefined, hotbar: {} };
game.macros = { get: (id) => macros.get(id) ?? null, contents: [] };

// A script macro waiting on a dialog nobody will ever answer.
macros.set("hang", { id: "hang", name: "Hang", type: "script", canExecute: true, execute: () => new Promise(() => {}) });
// A script macro that rolls: its message arrives through createChatMessage, authored by this user.
macros.set("roll", { id: "roll", name: "Atak", type: "script", canExecute: true,
  execute: async () => { Hooks.callAll("createChatMessage", { author: { id: "gm" }, rolls: [{ total: 17 }], content: "" }); } });

const { executeMacro } = await import("../../scripts/execute.mjs");
const { CAPTURE_MAX_MS, CAPTURE_MS } = await import("../../scripts/constants.mjs");

const flush = async () => { for ( let i = 0; i < 20; i++ ) await Promise.resolve(); };

test("a run that never settles stops capturing after CAPTURE_MAX_MS, so a later roll is attributed", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // Search fires: no board needed, and no args.
    executeMacro("r1", { macroId: "hang", args: null, tile: null, board: "", damaged: false, command: "", via: "search" });
    await flush();
    mock.timers.tick(CAPTURE_MAX_MS + 1);
    await flush();

    const run = executeMacro("r2", { macroId: "roll", args: null, tile: null, board: "", damaged: false, command: "", via: "search" });
    await flush();
    mock.timers.tick(CAPTURE_MS + 1);
    await run;
    await flush();

    const answer = posted.find(p => p.reqId === "r2");
    assert.ok(answer, "the second run answered");
    assert.equal(answer.ok, true);
    assert.equal(answer.text, "17", `the roll must be attributed to the only live run: ${JSON.stringify(answer)}`);
  } finally {
    mock.timers.reset();
  }
});
