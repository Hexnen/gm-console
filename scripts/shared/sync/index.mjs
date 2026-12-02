// moinen-sync: shared multi-client primitives for Moinen's Foundry v14 modules (design: dev-shared/sync-primitives.md).
// Vendored byte-identical into each module's scripts/shared/sync/ by dev-shared/moinen-sync/sync.mjs; never edit a copy.
//
//   import { sync } from "./shared/sync/index.mjs";
//   Hooks.once("init", () => {
//     const S = sync("my-module");            // needs "socket": true in module.json
//     S.role.define("writer", "activeGM");
//     S.rpc.handle("op", (data, {sender}) => ..., {role: "writer", auth: (user) => user.isGM});
//     S.bus.on("fx", (body, {sender}) => ..., {from: "gm"});
//   });
//   const S = sync("my-module");  S.page.acting(); S.role.isMine("writer"); await S.rpc.ask("op", {...}); S.bus.emit("fx", {...});
//   stage 1b: S.docWrite (S5), S.worldStore(key, {ops}) (S6, in init), S.lease(doc, path) (S7), S.formBaseline(read) (S8),
//   S.settings (S9), S.scope / S.latestOnly / S.refShared / S.sceneGuard (S10), S.replay / S.canSee (S11).
//
// Several modules carry copies: every copy registers in globalThis.MoinenSync.copies when its file loads; the first sync() call
// (in init or later: all esmodules are loaded by then) picks ONE copy by registry.mjs's rule and that copy builds the page
// singleton (S1) and every module's handles. Importing this file in node does nothing Foundry-related.
import { VERSION } from "./version.mjs";
import { STAMP } from "./stamp.mjs";
import { createPage, createModule, createSync } from "./core.mjs";
import { foundryIO } from "./foundry-io.mjs";
import { chooseCopy, carrierOf, moduleOf } from "./registry.mjs";
import { makeTrace } from "./trace.mjs";

import { formBaseline } from "./form-baseline.mjs";
import { latestOnly, refShared } from "./scope.mjs";
import { canSee, mulberry32 } from "./replay.mjs";

export { VERSION, STAMP, createSync, createModule, createPage, formBaseline, latestOnly, refShared, canSee, mulberry32 };

const REG = (globalThis.MoinenSync ??= { copies: [], handles: new Map(), page: null, io: null, build: null });
REG.trace ??= makeTrace();
const BASE = new URL("./", import.meta.url).href;
if ( !REG.copies.some((c) => c.base === BASE) ) {
  REG.copies.push({ version: VERSION, stamp: STAMP, base: BASE, module: moduleOf(BASE), createPage, createModule, foundryIO });
  if ( REG.build && REG.build.version !== VERSION ) console.warn(`moinen-sync | copy ${VERSION} (${moduleOf(BASE)}) loaded after ${REG.build.version} was chosen; used after a reload`);
}

/** The module's handles {page, role, rpc, bus, trace}; call in Foundry's init or later. */
export function sync(moduleId) {
  if ( REG.handles.has(moduleId) ) return REG.handles.get(moduleId);
  const game = globalThis.game;
  if ( !game?.modules?.get ) throw new Error("moinen-sync: sync() needs Foundry (call it in init or later)");
  if ( !REG.page ) {
    const { best, why, warn } = chooseCopy(REG.copies);
    if ( warn ) console.warn(`moinen-sync | ${warn}`);
    const hasSocket = (id) => { const m = game.modules.get(id); return !!(m?.active && m.socket); };
    const carrier = carrierOf([...REG.copies.map((c) => c.module), moduleId], hasSocket);
    REG.io = best.foundryIO({ trace: REG.trace });
    REG.page = best.createPage(REG.io, { channel: carrier ? `module.${carrier}` : null });
    REG.chosen = best;
    REG.build = Object.freeze({ version: best.version, hash: best.stamp?.hash ?? null, module: best.module, why, carrier,
      copies: REG.copies.map((c) => ({ version: c.version, hash: c.stamp?.hash ?? null, module: c.module })) });
    if ( !carrier ) console.warn("moinen-sync | no carrier module with \"socket\": true: every page of a user acts on its own");
  }
  const h = REG.chosen.createModule({ io: REG.io, page: REG.page, ns: moduleId });
  REG.handles.set(moduleId, h);
  return h;
}
