// Event ring of one page (sync-primitives.md §4: "every primitive writes its events to a ring"). Off by default in Foundry
// (globalThis.MoinenSync.trace.on = true to record); the simulator turns it on per page and asserts on it.
//   trace.push({ kind, ... })   adds { at, ...ev } when on; the oldest entries fall out past `size`
//   trace.items                 the entries, oldest first
export function makeTrace({ size = 500, on = false, now = () => Date.now() } = {}) {
  const t = {
    on, size, items: [],
    push(ev) {
      if ( !t.on ) return;
      t.items.push({ at: now(), ...ev });
      if ( t.items.length > t.size ) t.items.splice(0, t.items.length - t.size);
    },
    clear() { t.items.length = 0; },
    of(kind) { return t.items.filter((e) => e.kind === kind); }
  };
  return t;
}
