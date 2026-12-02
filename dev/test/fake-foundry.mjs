// Minimal stand-ins for the Foundry globals the tested files touch (node only, dev/ is not shipped).
// The User flag store merges updates the way the server does: key by key, plain objects recurse, everything
// else (arrays included) replaces, ForcedDeletion / "-=key" delete.

export class ForcedDeletion {}

const plain = (v) => !!v && (typeof v === "object") && !Array.isArray(v) && !(v instanceof ForcedDeletion);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** Merge `update` into `target` in place (server semantics, simplified). */
export function merge(target, update) {
  for ( const [k, v] of Object.entries(update) ) {
    if ( k.startsWith("-=") ) { delete target[k.slice(2)]; continue; }
    if ( v instanceof ForcedDeletion ) { delete target[k]; continue; }
    if ( plain(v) && plain(target[k]) ) merge(target[k], v);
    else if ( plain(v) ) { target[k] = {}; merge(target[k], v); }
    else target[k] = clone(v);
  }
  return target;
}

/**
 * A "server" holding one user's flags, and per-tab users that hold a LOCAL copy which only changes when the
 * server broadcasts (deliver()). update() sends to the server and resolves once the server applied it; the
 * echo to every tab is queued and delivered by deliver() (or at once with autoDeliver).
 */
export function makeServer(initial = {}) {
  const server = { flags: clone(initial), tabs: [], log: [] };
  server.tab = (name, { autoDeliver = true } = {}) => {
    const local = { flags: clone(server.flags) };
    const pending = [];
    const user = {
      name,
      isGM: true,
      hotbar: {},
      getFlag: (scope, key) => local.flags?.[scope]?.[key],
      setFlag: (scope, key, value) => user.update({ flags: { [scope]: { [key]: value } } }),
      async update(changes) {
        server.log.push({ tab: name, changes });
        merge(server, changes);
        for ( const t of server.tabs ) t.receive(changes);
        if ( autoDeliver ) deliverAll();
        return user;
      }
    };
    const tab = {
      name, user, local, pending,
      receive: (changes) => pending.push(clone(changes)),
      // the broadcasts so far reach this tab: its local copy becomes the server's
      deliver: () => { pending.length = 0; local.flags = clone(server.flags); }
    };
    const deliverAll = () => { for ( const t of server.tabs ) if ( t.autoDeliver !== false ) t.deliver(); };
    tab.autoDeliver = autoDeliver;
    server.tabs.push(tab);
    return tab;
  };
  return server;
}

/** Install a fake `game` / `foundry` for a tab; returns the previous values. */
export function install(tab, { settings = {}, scenes = [] } = {}) {
  globalThis.foundry = {
    data: { operators: { ForcedDeletion } },
    utils: { deepClone: clone, escapeHTML: (s) => String(s) }
  };
  globalThis.game = {
    user: tab?.user ?? null,
    userId: "u1",
    system: { id: "testsys", title: "Test System" },
    scenes: { current: null, active: null, get: (id) => scenes.find((s) => s.id === id) ?? null },
    settings: {
      get: (ns, key) => {
        const k = `${ns}.${key}`;
        if ( !(k in settings) ) throw new Error(`setting ${k} is not registered`);
        return settings[k];
      }
    }
  };
}
