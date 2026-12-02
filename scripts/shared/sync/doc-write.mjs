// S5 `docWrite`: document writes that never lose another writer's update (sync-primitives.md §4 S5; patterns P2, P4).
//
//   docWrite.patch(doc, prefix, next, {stored, options})   write `next` at `prefix` as per-key dotted paths: only keys whose
//        value changed, keys `next` lacks as deletions (F8). Resolves with the update's result, or null when nothing changed.
//   docWrite.keyed(doc, path)   a collection keyed by id at `path` (replaces arrays: each writer touches only its own keys)
//        .get(id) .all() .has(id)  .add(id, v) -> false when the id exists already  .set(id, v)  .remove(id)  .patch(id, next)
//   docWrite.counter(doc, path, {bucket})   increments: every page books into its own share `path.<pageId>` and only it
//        writes that key (its own queue, read fresh), the value is the sum. bucket: () => string (e.g. "2026-11"): shares live at
//        `path.<bucket>.<pageId>`, the value sums the current bucket, an add deletes the older buckets (pattern: ai-gen spend).
//        .add(n) .value() .mine()
//   docWrite.queue(doc)   this page's writes to one document one at a time: .run(build) calls build(current) when its turn
//        comes (never when queued: bughunt R3-77) and writes what it returns ({changes, options} or a changes object; null = skip).
//        A write with no answer for WRITE_MS rejects "writeTimeout" and the queue moves on (F18: Foundry never settles it).
//        The counter refuses with "stale" on a stale page (D19).
//   docWrite.gate({reload, waiting})   saveGate (moinen-maps own-write.mjs) with the echo told by PAGE tag, never by user id:
//        .send(doc, changes, options) .track(promise) .echo(options) -> "keep" | "own" | "load"  .idle() .reset() .onRemote(fn)
//        A rejected write calls reload (the local state may hold a change that never landed).
//   docWrite.options(extra) = page.mark(extra): {...extra, msPage: page.id} (F7);  docWrite.isOwn(options)
//
// `doc`: a Document or UUID in Foundry (io.doc), a doc id in the simulator, or any {read(), update(changes, options)}.
// Foundry facts: F4 [K] server-backend.mjs (semaphore, path-by-path merge, last write wins, no CAS), F5 [K] client-backend.mjs:
// 246-266 (diff against the LOCAL copy; empty = nothing sent), F7 [K] (options reach every client), F8 [K] operators.mjs.
// Rule: arrays in flags written by more than one client are forbidden; use keyed().

/** Deep equality of JSON-like values; null and a missing value are the same ("not set"). From moinen-maps flag-diff.mjs. */
export function equal(a, b) {
  if ( a === b ) return true;
  if ( a == null || b == null ) return a == null && b == null;
  if ( typeof a !== "object" || typeof b !== "object" ) return false;
  if ( Array.isArray(a) !== Array.isArray(b) ) return false;
  if ( Array.isArray(a) ) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  const ka = Object.keys(a).filter((k) => a[k] != null), kb = Object.keys(b).filter((k) => b[k] != null);
  return ka.length === kb.length && ka.every((k) => equal(a[k], b[k]));
}

export const plain = (v) => !!v && typeof v === "object" && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** A valid single key (no dot, no operator prefix). */
export const safeKey = (k) => typeof k === "string" && /^[A-Za-z0-9_-]+$/.test(k);

export const getPath = (obj, path) => (path ? String(path).split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj) : obj);

/**
 * The value to write over `stored` so the result is exactly `next`: an update MERGES objects key by key, so every key `next`
 * lacks, at any depth, becomes a deletion (del()). Arrays and other values replace as they are. (flag-diff.mjs `replacing`)
 */
export function replacing(stored, next, del) {
  if ( !plain(next) ) return next;
  const out = {};
  for ( const [k, v] of Object.entries(next) ) if ( v !== undefined ) out[k] = replacing(plain(stored) ? stored[k] : undefined, v, del);
  if ( plain(stored) ) for ( const k of Object.keys(stored) ) if ( !(k in out) && stored[k] !== undefined ) out[k] = del();
  return out;
}

/** The dotted-path update that turns `stored` into `next` at `prefix`; {} when they are equal. */
export function diffPaths(prefix, stored, next, del) {
  const upd = {};
  if ( plain(stored) && plain(next) ) {
    for ( const [k, v] of Object.entries(next) ) {
      if ( v === undefined ) continue;
      if ( !equal(stored[k], v) ) upd[`${prefix}.${k}`] = replacing(stored[k], v, del);
    }
    for ( const k of Object.keys(stored) ) if ( (!(k in next) || next[k] === undefined) && stored[k] != null ) upd[`${prefix}.${k}`] = del();
  } else if ( !equal(stored, next) ) {
    if ( next === undefined ) upd[prefix] = del();
    else upd[prefix] = replacing(stored, next, del);
  }
  return upd;
}

export const WRITE_MS = 15000;

/**
 * F18 [K]: Foundry's socket dispatch has no timeout; a write whose answer died with the connection never settles. `timed(p)`
 * settles like p, or rejects Error(code) after ms (default WRITE_MS, "writeTimeout"), so a queue behind it moves on. The write
 * itself may still land later. 0.2.7 D112/D113: the lease uses it, and modules guard their own server writes with it.
 */
export function timed(p, { ms = WRITE_MS, code = "writeTimeout", setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let t;
  const guard = new Promise((_, reject) => { t = setTimer(() => reject(new Error(code)), ms); });
  return Promise.race([Promise.resolve(p), guard]).finally(() => clearTimer(t));
}

export function createDocWrite({ io, page }) {
  const del = () => (typeof io.deletion === "function" ? io.deletion() : null);
  const log = (kind, extra) => io.trace?.push({ page: page.id, kind: `doc.${kind}`, ...extra });
  const handleOf = (ref) => {
    if ( ref && typeof ref.read === "function" && typeof ref.update === "function" ) return ref;
    const h = io.doc?.(ref);
    if ( !h ) throw new Error(`moinen-sync: no document ${String(ref?.uuid ?? ref?.id ?? ref)}`);
    return h;
  };
  const write = (h, changes, options) => {
    if ( !Object.keys(changes).length ) return Promise.resolve(null);
    log("write", { doc: h.id, keys: Object.keys(changes) });
    return h.update(changes, page.mark(options));
  };

  // one queue per document on this page (the counter and queue() share it)
  const queues = new Map();
  function queueOf(h) {
    const key = h.id ?? h;
    let q = queues.get(key);
    if ( !q ) {
      let chain = Promise.resolve();
      q = {
        run(build) {
          const p = chain.then(async () => {
            const out = await build(h.read());
            if ( out == null ) return null;
            const { changes, options } = out.changes && typeof out.changes === "object" ? out : { changes: out, options: {} };
            // F18 [K]: a write whose ack died with the connection never settles: the queue moves on after WRITE_MS
            let t;
            const guard = new Promise((_, reject) => { t = io.setTimer(() => reject(new Error("writeTimeout")), WRITE_MS); });
            return Promise.race([write(h, changes, options), guard]).finally(() => io.clearTimer(t));
          });
          chain = p.catch(() => {});
          return p;
        }
      };
      queues.set(key, q);
    }
    return q;
  }

  const api = {
    options: (extra = {}) => page.mark(extra),
    isOwn: (options) => page.isOwn(options),
    diff: (prefix, stored, next) => diffPaths(prefix, stored, next, del),

    patch(doc, prefix, next, { stored, options = {} } = {}) {
      const h = handleOf(doc);
      const before = stored !== undefined ? stored : getPath(h.read(), prefix);
      return write(h, diffPaths(prefix, before, next, del), options);
    },

    queue(doc) { return queueOf(handleOf(doc)); },

    keyed(doc, path) {
      const h = handleOf(doc);
      const all = () => getPath(h.read(), path) ?? {};
      const check = (id) => { if ( !safeKey(id) ) throw new Error(`moinen-sync: bad key "${id}" (letters, digits, _ and - only)`); };
      return {
        get: (id) => all()[id],
        has: (id) => all()[id] != null,
        all: () => ({ ...all() }),
        /** false when the id is taken already (in this page's copy: two pages adding the SAME id at once is last-write-wins) */
        async add(id, v) {
          check(id);
          if ( all()[id] != null ) return false;
          await write(h, { [`${path}.${id}`]: replacing(undefined, v, del) }, {});
          return true;
        },
        set(id, v) { check(id); return write(h, diffPaths(`${path}.${id}`, all()[id], v, del), {}); },
        patch(id, next) { check(id); return write(h, diffPaths(`${path}.${id}`, all()[id], { ...(all()[id] ?? {}), ...next }, del), {}); },
        remove(id) { check(id); return all()[id] == null ? Promise.resolve(null) : write(h, { [`${path}.${id}`]: del() }, {}); }
      };
    },

    counter(doc, path, { bucket = null } = {}) {
      const h = handleOf(doc);
      const q = queueOf(h);
      const at = () => (bucket ? `${path}.${bucket()}` : path);
      const shares = () => getPath(h.read(), at()) ?? {};
      const sum = (o) => Object.values(o ?? {}).reduce((a, v) => a + (Number(v) || 0), 0);
      return {
        value: () => sum(shares()),
        mine: () => Number(shares()[page.id]) || 0,
        add(n = 1) {
          return q.run((cur) => {
            // D19: a stale page's copy may lack the echo of its own last add: adding onto it would lose that add
            if ( page.stale?.() ) throw new Error("stale");
            const b = bucket ? bucket() : null;
            const base = bucket ? `${path}.${b}` : path;
            const own = Number(getPath(cur, base)?.[page.id]) || 0;   // only this page writes this key: its copy is current
            const changes = { [`${base}.${page.id}`]: own + Number(n) };
            if ( bucket ) for ( const k of Object.keys(getPath(cur, path) ?? {}) ) if ( k !== b ) changes[`${path}.${k}`] = del();
            return changes;
          });
        }
      };
    },

    gate({ reload = () => {}, waiting = () => false } = {}) {
      let inFlight = 0, stale = false, gen = 0;
      const remote = new Set();
      const g = {
        get inFlight() { return inFlight; },
        get stale() { return stale; },
        async send(doc, changes, options = {}) {
          const h = handleOf(doc);
          return g.track(write(h, changes, options));
        },
        /** a write sent without send(): counted the same way */
        track(promise) {
          const my = gen; inFlight++;
          return Promise.resolve(promise).catch((e) => {
            if ( my === gen ) stale = true;   // the server refused it: the local state may hold a change that never landed
            throw e;
          }).finally(() => {
            if ( my !== gen ) return;         // a write of a document left meanwhile (reset): it counts no more
            inFlight = Math.max(0, inFlight - 1);
            g.idle();
          });
        },
        /** at the document's update hook: what to do with this update (the hooks of an update run before its promise settles) */
        echo(options) {
          const own = page.isOwn(options);
          if ( !own ) for ( const fn of [...remote] ) { try { fn(options); } catch ( e ) { console.warn("moinen-sync | gate onRemote", e); } }
          const others = inFlight - (own ? 1 : 0);
          if ( others > 0 || waiting() ) { if ( !own ) stale = true; log("echo", { what: "keep", own }); return "keep"; }
          if ( own && !stale ) return "own";
          stale = false;
          log("echo", { what: "load", own });
          return "load";
        },
        /** nothing (more) to write: read the document now if an echo was kept back for it */
        idle() {
          if ( inFlight || !stale || waiting() ) return false;
          stale = false;
          try { reload(); } catch ( e ) { console.warn("moinen-sync | gate reload", e); }
          return true;
        },
        reset() { gen++; inFlight = 0; stale = false; },
        /** fn(options) on every other page's write seen by echo() (undo stacks: clear or rebase, Dodatek B 3) */
        onRemote(fn) { remote.add(fn); return () => remote.delete(fn); }
      };
      return g;
    }
  };
  return api;
}
