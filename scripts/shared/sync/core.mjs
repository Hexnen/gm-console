// Assembly without Foundry globals: the same code runs in Foundry (index.mjs + foundry-io.mjs) and in node (test/sim.mjs).
//   const page = createPage(io, {channel})                 one per page (S1), on the carrier module's socket
//   const S = createModule({io, page, ns: "my-module"})    one per module (S2-S11, below)
//   const S = createSync({io, ns, channel})                both at once (node tests, a page with one module)
// S: {version, ns, page (S1), role (S2), rpc (S3), bus (S4), docWrite (S5), worldStore (S6), lease (S7), formBaseline (S8),
//     settings (S9), scope / latestOnly / refShared / sceneGuard (S10), replay / canSee (S11), trace}
// Everything past S4 is built lazily or wires its hooks on first use, so a module (or a node stub io) that never calls it
// needs none of the io members it would use.
import { createPage } from "./page.mjs";
import { createRoles } from "./role.mjs";
import { createRpc } from "./rpc.mjs";
import { createBus } from "./bus.mjs";
import { createDocWrite } from "./doc-write.mjs";
import { createWorldStores } from "./world-store.mjs";
import { createLeases } from "./lease.mjs";
import { formBaseline } from "./form-baseline.mjs";
import { createSettings } from "./settings.mjs";
import { createScopes } from "./scope.mjs";
import { createReplay, canSee } from "./replay.mjs";
import { VERSION } from "./version.mjs";

export { createPage };

export function createModule({ io, page, ns, channel = `module.${ns}`, tickMs } = {}) {
  if ( typeof ns !== "string" || !ns ) throw new Error("moinen-sync: createModule needs the module id (ns)");
  const role = createRoles({ io, page, tickMs });
  const rpc = createRpc({ io, page, roles: role, ns });
  const bus = createBus({ io, page, channel });
  const docWrite = createDocWrite({ io, page });
  let stores = null, leases = null;
  const scopes = createScopes({ io });
  return {
    version: VERSION, ns, page, role, rpc, bus, docWrite,
    worldStore: (key, opts) => (stores ??= createWorldStores({ io, page, roles: role, rpc }))(key, opts),
    lease: (doc, path, opts) => (leases ??= createLeases({ io, page, docWrite }))(doc, path, opts),
    formBaseline,
    settings: createSettings({ io, page }),
    scope: scopes.scope, latestOnly: scopes.latestOnly, refShared: scopes.refShared, sceneGuard: scopes.sceneGuard,
    replay: createReplay({ io, page }), canSee,
    trace: io.trace ?? null
  };
}

export function createSync({ io, ns, channel = `module.${ns}`, pageChannel = channel, settleMs, pingMs, watchMs, tickMs } = {}) {
  const page = createPage(io, { channel: pageChannel, settleMs, pingMs, watchMs });
  return createModule({ io, page, ns, channel, tickMs });
}
