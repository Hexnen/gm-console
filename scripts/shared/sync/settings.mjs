// S9 `settings`: one way to read, cache and watch settings (sync-primitives.md §4 S9; pattern P11). Generalises moinen-maps
// workspace onSetting/onWorldSetting + setting-cache.mjs and gm-console's `storage` listener.
//
//   S.settings.get(key, fallback)   "namespace.name"; never throws (before init, unregistered, broken JSON: fallback)
//   S.settings.cached(key, fallback)   the same through a cache, dropped on every change of the key: this tab's client write
//                                   (clientSettingChanged), any world write (create/update/deleteSetting, every client), and a
//                                   client write in ANOTHER tab of this browser (the `storage` event)
//   S.settings.watch(keys, fn)      fn(key, value, {source: "client"|"world"|"storage", userId, options, own}); returns off().
//                                   Client settings: also changes made in other tabs (F10 [K]: Foundry's onChange and
//                                   clientSettingChanged run only in the writing tab: bughunt R5-71). Fires once per change.
//   S.settings.set(key, value, options)   game.settings.set with this page's tag (watchers see own: true)
// Facts: F9 [K], F10 [K] (client-settings.mjs:221 get reads localStorage live, :312-329), `storage` fires in the OTHER tabs
// of the same origin [W] (gm-console relies on it).

export function createSettings({ io, page }) {
  const cache = new Map();
  const watchers = new Set();
  let off = null;
  const wire = () => {
    if ( off || !io.settings?.onChange ) return;
    off = io.settings.onChange((key, info = {}) => {
      cache.delete(key);
      for ( const w of [...watchers] ) {
        if ( !w.keys.has(key) ) continue;
        let value;
        try { value = io.settings.get(key); } catch { value = undefined; }
        try { w.fn(key, value, { source: info.source ?? null, userId: info.userId ?? null, options: info.options ?? {}, own: page.isOwn(info.options) }); }
        catch ( e ) { console.warn(`moinen-sync | settings watch ${key}`, e); }
      }
    });
  };
  const s = {
    get(key, fallback) {
      try {
        const v = io.settings?.get(key);
        return v === undefined ? fallback : v;
      } catch { return fallback; }
    },
    cached(key, fallback) {
      wire();
      if ( cache.has(key) ) return cache.get(key);
      let v;
      try { v = io.settings?.get(key); } catch { return fallback; }   // not registered yet: not cached
      if ( v === undefined ) return fallback;
      if ( off ) cache.set(key, v);   // without change events a cache could go stale: read live instead
      return v;
    },
    watch(keys, fn) {
      wire();
      const w = { keys: new Set([].concat(keys)), fn };
      watchers.add(w);
      return () => watchers.delete(w);
    },
    set(key, value, options = {}) { return io.settings.set(key, value, page.mark(options)); },
    /** tests: drop the cache */
    clear() { cache.clear(); }
  };
  return s;
}
