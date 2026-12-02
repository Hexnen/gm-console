// S8 `formBaseline`: a form saves only the fields its user changed, onto the FRESH state (sync-primitives.md §4 S8; pattern
// P5). From the ai-gen hub (#baseline, #shownForm, syncLimit, tierEditsOnto). Pure: no Foundry, no io.
//
//   const fb = formBaseline(readCurrent, {identity})   at render: baseline = the form values = readCurrent() (an object;
//        nested objects become dotted field names "a.b", arrays are one field)
//   fb.set(field, value)      the user edited a field
//   fb.get(field) / fb.values()   the form's values (flat / nested)
//   fb.dirty(field) / fb.changed()   fields that differ from the baseline / {field: value} of them
//   fb.follow(field, value)   a remote change of one field: an untouched field takes it (value and baseline) -> true; a field
//                             the user edited keeps the user's value -> false (a conflict the form may show)
//   fb.refresh()              re-read everything the same way -> {updated: [fields], conflicts: [fields]}
//   await fb.save(write)      write(patch, {fresh, merged}): patch = changed() only; fresh = readCurrent() now; merged = fresh
//                             with the patch on top (what the record will be). Nothing changed: write is not called (null).
//                             After it: baseline = values = merged. identity: () => key of the record the form shows (id plus
//                             whatever re-keys it): save refuses with "recordChanged" when it is not the key from render time
//                             (bughunt R5-23, R5-39: a menu kept an index/record that was renumbered or replaced meanwhile).
//   fb.reset()                baseline and values from readCurrent() again (after a successful external save, a reopen)

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** null and missing are the same; JSON-like deep equality */
export function same(a, b) {
  if ( a === b ) return true;
  if ( a == null || b == null ) return a == null && b == null;
  if ( typeof a !== "object" || typeof b !== "object" ) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function flattenFields(obj, pre = "", out = {}) {
  for ( const [k, v] of Object.entries(obj ?? {}) ) {
    const p = pre ? `${pre}.${k}` : k;
    if ( isObj(v) && Object.keys(v).length ) flattenFields(v, p, out);
    else out[p] = v;
  }
  return out;
}

export function expandFields(flat) {
  const out = {};
  for ( const [p, v] of Object.entries(flat) ) {
    const parts = p.split("."), last = parts.pop();
    let o = out;
    for ( const k of parts ) { if ( !isObj(o[k]) ) o[k] = {}; o = o[k]; }
    o[last] = v;
  }
  return out;
}

const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

export function formBaseline(readCurrent, { identity = null } = {}) {
  if ( typeof readCurrent !== "function" ) throw new Error("moinen-sync: formBaseline needs readCurrent()");
  let base = {}, values = {}, ident = null;
  const read = () => flattenFields(copy(readCurrent() ?? {}));
  const fb = {
    reset() { base = read(); values = copy(base); ident = identity ? identity() : null; return fb; },
    get: (field) => values[field],
    set(field, value) { values[field] = value; return fb.dirty(field); },
    values: () => expandFields(copy(values)),
    baseline: () => expandFields(copy(base)),
    dirty: (field) => !same(values[field], base[field]),
    changed() {
      const out = {};
      for ( const f of new Set([...Object.keys(values), ...Object.keys(base)]) ) if ( fb.dirty(f) ) out[f] = copy(values[f]);
      return out;
    },
    follow(field, value) {
      if ( fb.dirty(field) ) return false;
      values[field] = copy(value); base[field] = copy(value);
      return true;
    },
    refresh() {
      const cur = read(), updated = [], conflicts = [];
      for ( const f of new Set([...Object.keys(cur), ...Object.keys(base)]) ) {
        if ( same(cur[f], base[f]) ) continue;
        if ( fb.dirty(f) ) { if ( !same(cur[f], values[f]) ) conflicts.push(f); continue; }
        values[f] = copy(cur[f]); base[f] = copy(cur[f]); updated.push(f);
      }
      return { updated, conflicts };
    },
    async save(write) {
      if ( identity && identity() !== ident ) throw new Error("recordChanged");
      const patch = fb.changed();
      if ( !Object.keys(patch).length ) return null;
      const fresh = read();
      const merged = { ...fresh, ...patch };
      await write(expandFields(copy(patch)), { fresh: expandFields(fresh), merged: expandFields(copy(merged)), fields: Object.keys(patch) });
      base = copy(merged); values = copy(merged);
      return patch;
    }
  };
  return fb.reset();
}
