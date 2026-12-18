// A question the GM refuses (ok:false: its tab dropped, the command threw) must not pass for an answer.
//   node --test dev/test/answer-refused.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../../relay/public/app.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** From `start` up to the first following `end` (inclusive). */
function cut(start, end = "\n}") {
  const a = SRC.indexOf(start);
  assert.ok(a >= 0, `missing ${start}`);
  const b = SRC.indexOf(end, a);
  assert.ok(b >= 0, `missing end of ${start}`);
  return SRC.slice(a, b + end.length);
}

function page() {
  const noop = () => {};
  const toasts = [];
  const ctx = vm.createContext({
    JSON, Map, gmOnline: true, haptics: { trigger: noop }, showToast: text => toasts.push(text),
    newId: () => "r1", setTimeout: noop, track: noop, takeCall: noop, authHeaders: h => h,
    fetch: async () => ({ ok: true }), CALL_SLOW_MS: 1, COMMAND_PREFIX: "!", PARAM_SEP: "?",
    answered: [], gaveUp: []
  });
  vm.runInContext(`
    ${cut("const answers = new Map();", ";")}
    ${cut("function takeAnswer(data)")}
    ${cut("async function sendCommand(")}
  `, ctx);
  const ask = () => vm.runInContext(
    'sendCommand("conds", {}, { onAnswer: d => answered.push(d), onGiveUp: () => gaveUp.push(1), fail: "F" })', ctx);
  return { ctx, ask, toasts };
}

test("a refused question gives up (retry) and says why, instead of answering", async () => {
  const p = page();
  await p.ask();
  assert.equal(p.ctx.takeAnswer({ reqId: "r1", ok: false, text: "zerwane" }), true, "still not a tile verdict");
  assert.equal(p.ctx.answered.length, 0);
  assert.equal(p.ctx.gaveUp.length, 1);
  assert.deepEqual(p.toasts, ["zerwane"]);
});

test("an accepted answer is delivered as before", async () => {
  const p = page();
  await p.ask();
  assert.equal(p.ctx.takeAnswer({ reqId: "r1", ok: true, conds: [] }), true);
  assert.equal(p.ctx.answered.length, 1);
  assert.equal(p.ctx.gaveUp.length, 0);
  assert.deepEqual(p.toasts, []);
});
