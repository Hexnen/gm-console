// GMC-4: board writes name only the boards that changed, so a second tab's board survives.
import test from "node:test";
import assert from "node:assert/strict";
import { ForcedDeletion, install, makeServer, merge } from "./fake-foundry.mjs";

install(null);
const B = await import("../../scripts/boards.mjs");
const { BOARDS_FLAG, MODULE_ID, boardsUpdate, readCollection, sanitizeCollection, writeCollection } = B;

const board = (name, macroId = "m1") => ({ name, groups: [{ id: "g", name: "G", items: [{ macroId, size: "1x1", confirm: false }] }] });
const coll = (boards) => sanitizeCollection({ version: 2, boards });
const flagsOf = (server) => server.flags[MODULE_ID][BOARDS_FLAG];

test("boardsUpdate names only changed boards and deletes dropped ones", () => {
  const raw = coll({ default: board("D"), "scene:a": board("A") });
  const next = coll({ default: board("D"), "scene:b": board("B") });
  const upd = boardsUpdate(raw, sanitizeCollection(raw), next);
  const boards = upd.flags[MODULE_ID][BOARDS_FLAG].boards;
  assert.deepEqual(Object.keys(boards).sort(), ["scene:a", "scene:b"]);
  assert.ok(boards["scene:a"] instanceof ForcedDeletion);
  assert.equal(boards["scene:b"].name, "B");
});

test("boardsUpdate returns null when nothing changed", () => {
  const raw = coll({ default: board("D") });
  assert.equal(boardsUpdate(raw, sanitizeCollection(raw), coll({ default: board("D") })), null);
});

test("boardsUpdate writes the whole collection when nothing keyed is stored", () => {
  const next = coll({ default: board("D") });
  assert.deepEqual(boardsUpdate(undefined, null, next), { flags: { [MODULE_ID]: { [BOARDS_FLAG]: next } } });
});

test("v13 fallback: deletion as -=key when there is no ForcedDeletion operator", () => {
  const saved = globalThis.foundry.data.operators;
  globalThis.foundry.data.operators = {};
  try {
    const raw = coll({ default: board("D"), x: board("X") });
    const upd = boardsUpdate(raw, sanitizeCollection(raw), coll({ default: board("D") }));
    assert.deepEqual(upd.flags[MODULE_ID][BOARDS_FLAG].boards, { "-=x": null });
  } finally { globalThis.foundry.data.operators = saved; }
});

test("two tabs: a board added by tab B while tab A deletes another survives (the old prune deleted it)", async () => {
  const server = makeServer({ [MODULE_ID]: { [BOARDS_FLAG]: coll({ default: board("D"), old: board("Old") }) } });
  const a = server.tab("A", { autoDeliver: false });
  const b = server.tab("B", { autoDeliver: false });

  // Tab A reads, then B adds "fresh" and that broadcast has NOT reached A yet.
  install(a);
  const seen = readCollection();
  const next = { version: seen.version, boards: { ...seen.boards } };
  delete next.boards.old;
  install(b);
  await b.user.update({ flags: { [MODULE_ID]: { [BOARDS_FLAG]: { boards: { fresh: board("Fresh", "m2") } } } } });

  install(a);
  await writeCollection(next, { reason: "delete old", base: seen, backup: false });
  const stored = flagsOf(server);
  assert.deepEqual(Object.keys(stored.boards).sort(), ["default", "fresh"]);
});

test("old algorithm for comparison: whole write + prune re-read after another tab's board landed loses it", () => {
  // The pre-GMC-4 commitCollection: setFlag(next) then delete every raw key not in next, re-reading raw
  // AFTER its own write, by which time the other tab's board had arrived in the local copy.
  const store = { [BOARDS_FLAG]: coll({ default: board("D"), old: board("Old") }) };
  const next = coll({ default: board("D") });
  merge(store, { [BOARDS_FLAG]: next });
  merge(store, { [BOARDS_FLAG]: { boards: { fresh: board("Fresh") } } });   // tab B's write lands in between
  const stale = Object.keys(store[BOARDS_FLAG].boards).filter((k) => !(k in next.boards));
  for ( const k of stale ) delete store[BOARDS_FLAG].boards[k];
  assert.ok(!("fresh" in store[BOARDS_FLAG].boards), "the old way deleted the other tab's board");
});

test("single tab: edit, add, delete land exactly", async () => {
  const server = makeServer({ [MODULE_ID]: { [BOARDS_FLAG]: coll({ default: board("D"), x: board("X") }) } });
  const a = server.tab("A");
  install(a);
  let c = readCollection();
  await writeCollection({ version: c.version, boards: { default: board("D2"), y: board("Y") } }, { base: c, backup: false });
  assert.deepEqual(Object.keys(flagsOf(server).boards).sort(), ["default", "y"]);
  assert.equal(flagsOf(server).boards.default.name, "D2");
  // the update named only what changed: default (edited), y (new), x (deleted)
  const last = server.log.at(-1).changes.flags[MODULE_ID][BOARDS_FLAG].boards;
  assert.deepEqual(Object.keys(last).sort(), ["default", "x", "y"]);
  c = readCollection();
  const before = server.log.length;
  await writeCollection(c, { base: c, backup: false });
  assert.equal(server.log.length, before, "an unchanged write sends nothing");
});
