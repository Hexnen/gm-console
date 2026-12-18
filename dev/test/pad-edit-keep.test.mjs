// The tablet must not lose a layout edit (relay/public/app.mjs). app.mjs is a page script, so the pieces under
// test are cut out of its source and run against small stubs.
//   node --test dev/test/pad-edit-keep.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../../relay/public/app.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** From `start` up to the first following `end` (inclusive). */
function cut(start, end) {
  const a = SRC.indexOf(start);
  assert.ok(a >= 0, `missing ${start}`);
  const b = SRC.indexOf(end, a);
  assert.ok(b >= 0, `missing end of ${start}`);
  return SRC.slice(a, b + end.length);
}

function page() {
  const noop = () => {};
  const timers = [];
  const ctx = vm.createContext({
    JSON, Map, Set,
    setTimeout: fn => timers.push(fn), clearTimeout: noop,
    showToast: noop, haptics: { trigger: noop }, render: noop, renderPickList: noop, renderPanel: noop,
    syncCombat: noop, syncFeed: noop, trackBoard: noop, awaitSnapshot: noop, isSnapshot: () => true,
    usableParams: p => p ?? [], newId: () => `r${timers.length}-${Math.random()}`, authHeaders: h => h,
    fetch: async (url, o) => { ctx.sent = JSON.parse(o.body); return { ok: true }; },
    picker: { hidden: true }, panel: { hidden: true }, drags: new Set()
  });
  vm.runInContext(`
    var state = { groups: [{ id: "g", name: "G", items: [{ macroId: "m", size: "1x1" }] }] };
    var editing = true, dirty = false, paramsItem = null, editSnapshot = null, editBoard = null, activeBoard = null;
    var onState;
    var source = { addEventListener: (name, fn) => { onState = fn; } };
    ${cut('source.addEventListener("state"', "\n  });")}
    ${cut("const saves = new Map();", ";")}
    ${cut("const SAVE_ACK_MS", ";")}
    var CALL_TIMEOUT_MS = 1;
    ${SRC.includes("const lateSaves") ? cut("const lateSaves", ";") + cut("let savedStep", ";") : ""}
    function strandEdit(m) { dirty = true; editing = true; refused = m; }
    var refused = null;
    ${SRC.includes("let posting") ? cut("let posting", ";") : ""}
    ${cut("function snapshotGroups()", "\n}")}
    ${cut("function awaitSave(", "\n}")}
    ${cut("function acceptSave(", "\n}")}
    ${cut("function takeSave(", "\n}")}
    ${cut("async function saveLayout()", "\n}")}
  `, ctx);
  const run = code => vm.runInContext(code, ctx);
  const snapshot = () => ctx.onState({ data: JSON.stringify({ groups: [{ id: "g", name: "G", items: [{ macroId: "m", size: "1x1" }] }] }) });
  return { ctx, run, snapshot, timers };
}

test("a GM snapshot while the parameter editor is open does not orphan the tile being edited", () => {
  const p = page();
  p.run("paramsItem = state.groups[0].items[0]");
  p.snapshot(); // a chat line, a hit point, a track: any of them
  p.run('paramsItem.params = [{ key: "n" }]; dirty = true'); // the user's first change in the editor
  assert.equal(p.run("state.groups[0].items[0].params?.length"), 1, "the edit is on the board that will be saved");
});

test("a change made while a save is waiting for its verdict stays unsaved", async () => {
  for ( const settle of ["ack", "timeout"] ) {
    const p = page();
    p.run('state.groups[0].items[0].size = "2x1"; dirty = true');
    await p.run("saveLayout()");
    p.run('state.groups[0].items[0].confirm = true; dirty = true'); // tapped before the GM answered
    if ( settle === "ack" ) p.run(`takeSave({ reqId: "${p.ctx.sent.reqId}", ok: true })`);
    else p.timers[0]();
    assert.equal(p.run("dirty"), true, `${settle}: the second change still needs saving`);
    p.snapshot();
    assert.equal(p.run("state.groups[0].items[0].confirm"), true, `${settle}: a snapshot does not wipe it`);
    assert.equal(p.run("!!editSnapshot[0].items[0].confirm"), false, `${settle}: discard goes back to what was saved`);
    assert.equal(p.run("editSnapshot[0].items[0].size"), "2x1");
  }
});

test("an accepted save with no further change is clean", async () => {
  const p = page();
  p.run('state.groups[0].items[0].size = "2x1"; dirty = true');
  await p.run("saveLayout()");
  p.run(`takeSave({ reqId: "${p.ctx.sent.reqId}", ok: true })`);
  assert.equal(p.run("dirty"), false);
});

/** Save once, let the 4 s pass, and change the board again. */
async function lateSave(p) {
  p.run('editBoard = activeBoard = { key: "default", label: "B", rev: "1" }');
  p.run('state.groups[0].items[0].size = "2x1"; dirty = true');
  await p.run("saveLayout()");
  const first = p.ctx.sent.reqId;
  p.timers[0]();
  p.run('state.groups[0].items[0].confirm = true; dirty = true');
  return first;
}
const verdict = (p, reqId, rev) => p.run(`takeSave({ reqId: "${reqId}", ok: ${!!rev},
  layout: ${rev ? `{ key: "default", rev: "${rev}" }` : "undefined"} })`);

test("a verdict later than the ack window still moves the edit onto the stored revision", async () => {
  const p = page();
  const first = await lateSave(p);
  assert.equal(verdict(p, first, "2"), true);
  assert.equal(p.run("dirty"), true, "the second change is still unsaved");
  await p.run("saveLayout()");
  assert.equal(p.ctx.sent.board.rev, "2");
});

test("a second save sent before the late verdict is refused once and resent by itself", async () => {
  const p = page();
  const first = await lateSave(p);
  await p.run("saveLayout()");
  const second = p.ctx.sent.reqId;
  verdict(p, first, "2");
  verdict(p, second, null);
  await new Promise(r => setImmediate(r));
  assert.equal(p.run("refused"), null);
  assert.notEqual(p.ctx.sent.reqId, second, "sent again");
  assert.equal(p.ctx.sent.board.rev, "2");
  assert.equal(p.ctx.sent.groups[0].items[0].confirm, true);
});

test("a refusal later than the ack window hands the edit back, even after a snapshot", async () => {
  const p = page();
  p.run('editBoard = activeBoard = { key: "default", label: "B", rev: "1" }');
  p.run('state.groups[0].items[0].size = "2x1"; dirty = true; editing = false');
  await p.run("saveLayout()");
  p.timers[0]();
  p.snapshot(); // the GM's board replaces the edit, which the page believes is stored
  verdict(p, p.ctx.sent.reqId, null);
  assert.ok(p.run("refused"));
  assert.equal(p.run("state.groups[0].items[0].size"), "2x1");
});

test("a save on the way out of edit mode that never reaches the GM keeps the edit", async () => {
  const p = page();
  let fail;
  p.ctx.fetch = () => new Promise((_, reject) => { fail = reject; });
  p.ctx.relayReason = () => "no gm connected";
  p.run('state.groups[0].items[0].size = "2x1"; dirty = true; editing = false'); // "Gotowe" -> "Zapisz"
  const saving = p.run("saveLayout()");
  p.snapshot(); // arrives while the request is still out
  assert.equal(p.run("state.groups[0].items[0].size"), "2x1", "not overwritten in flight");
  fail(new Error("503"));
  await saving;
  p.snapshot(); // the GM comes back and publishes their board
  assert.equal(p.run("state.groups[0].items[0].size"), "2x1", "not overwritten after the failure");
  assert.equal(p.run("editing && dirty"), true);
});

test("a late refusal does not put one board's layout into an edit of another board", async () => {
  const p = page();
  p.run('editBoard = activeBoard = { key: "a", label: "A", rev: "1" }');
  p.run('state.groups[0].items[0].size = "2x1"; dirty = true; editing = false');
  await p.run("saveLayout()");
  p.timers[0]();
  // the GM moved to another board and the user opened edit mode there, nothing changed yet
  p.run('activeBoard = editBoard = { key: "b", label: "B", rev: "7" }; editing = true');
  p.run('state.groups = [{ id: "g", name: "G", items: [{ macroId: "other", size: "1x1" }] }]; editSnapshot = snapshotGroups()');
  verdict(p, p.ctx.sent.reqId, null);
  assert.equal(p.run("state.groups[0].items[0].macroId"), "other", "board B keeps its own tiles");
  assert.equal(p.run("editSnapshot[0].items[0].macroId"), "other", "and its own way back");
});
