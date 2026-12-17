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
