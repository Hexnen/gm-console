// S10 `scope`: lifecycle and async results (sync-primitives.md §4 S10; pattern P10). Generalises the hookIds push/splice/off
// copies in IPU and the #hooks of the balancer, pixel-vfx and ai-gen apps. Rule that goes with it: every write after an
// `await` passes a sceneGuard or latest.is first.
//
//   const sc = S.scope(name)   sc.on(hook, fn) / sc.timer(fn, ms) / sc.interval(fn, ms) / sc.listen(target, ev, fn, opts) /
//                              sc.worker(w) (terminate on dispose) / sc.add(disposeFn) / sc.child(name) / sc.signal (AbortSignal)
//   sc.dispose()               undoes everything, last in first out, once; anything registered after it is undone at once
//   sc.alive
//   const latest = S.latestOnly()   const t = latest.begin(); await ...; if ( !latest.is(t) ) return;   (+ cancel())
//   const shared = S.refShared(create, destroy, {idleMs})   one shared worker/model: acquire() -> Promise<instance>,
//                              release(), use(fn); destroyed when the last user releases (after idleMs), never while one
//                              still uses it (bughunt R3-30, R5-49, R5-50: closing one window killed another window's worker)
//   const ok = S.sceneGuard(sceneId = the current scene)   ok() is false once this page's canvas shows another scene
//                              (R1-10, R4-68, R5-28: a write of the old scene landed in the new one)
// io: hooks.on returns a token for hooks.off (Foundry: the hook id); setTimer/clearTimer; sceneId().

export function latestOnly() {
  let cur = 0;
  return { begin: () => ++cur, is: (t) => t === cur, cancel: () => { cur++; } };
}

export function refShared(create, destroy = () => {}, { idleMs = 0, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let count = 0, inst = null, has = false, creating = null, idle = null;
  const drop = () => {
    idle = null;
    if ( count > 0 || !has ) return;
    const v = inst; inst = null; has = false;
    try { destroy(v); } catch ( e ) { console.warn("moinen-sync | refShared destroy", e); }
  };
  const r = {
    get count() { return count; },
    get alive() { return has; },
    acquire() {
      count++;
      if ( idle ) { clearTimer(idle); idle = null; }
      if ( has ) return Promise.resolve(inst);
      creating ??= Promise.resolve().then(create).then((v) => {
        creating = null; inst = v; has = true;
        if ( count === 0 ) drop();   // every user released while it was being made
        return v;
      }, (e) => { creating = null; throw e; });
      return creating.catch((e) => { count = Math.max(0, count - 1); throw e; });
    },
    release() {
      if ( count <= 0 ) return;
      count--;
      if ( count > 0 || creating ) return;
      if ( idleMs > 0 ) idle = setTimer(drop, idleMs); else drop();
    },
    async use(fn) { const v = await r.acquire(); try { return await fn(v); } finally { r.release(); } }
  };
  return r;
}

export function createScopes({ io }) {
  function scope(name = "scope") {
    const undo = [];
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    let alive = true;
    const add = (fn) => {
      if ( !alive ) { try { fn(); } catch ( e ) { console.warn(`moinen-sync | scope ${name}`, e); } return fn; }
      undo.push(fn);
      return fn;
    };
    const sc = {
      name,
      get alive() { return alive; },
      signal: ctrl?.signal ?? null,
      add,
      on(hook, fn) {
        if ( !alive ) return null;
        const guarded = (...a) => (alive ? fn(...a) : undefined);
        const token = io.hooks?.on(hook, guarded);
        add(() => { if ( io.hooks?.off ) io.hooks.off(hook, token ?? guarded); });
        return token;
      },
      timer(fn, ms) {
        if ( !alive ) return null;
        const t = io.setTimer(() => { if ( alive ) fn(); }, ms);
        add(() => io.clearTimer(t));
        return t;
      },
      interval(fn, ms) {
        if ( !alive ) return null;
        let t = null;
        const tick = () => { if ( !alive ) return; t = io.setTimer(tick, ms); try { fn(); } catch ( e ) { console.warn(`moinen-sync | scope ${name} interval`, e); } };
        t = io.setTimer(tick, ms);
        add(() => io.clearTimer(t));
        return { stop: () => io.clearTimer(t) };
      },
      listen(target, ev, fn, opts) {
        if ( !alive || !target?.addEventListener ) return null;
        target.addEventListener(ev, fn, opts);
        add(() => target.removeEventListener(ev, fn, opts));
        return fn;
      },
      worker(w) { add(() => { try { w?.terminate?.(); } catch {} }); return w; },
      child(childName) { const c = scope(`${name}/${childName}`); add(() => c.dispose()); return c; },
      dispose() {
        if ( !alive ) return;
        alive = false;
        try { ctrl?.abort(); } catch {}
        while ( undo.length ) { const fn = undo.pop(); try { fn(); } catch ( e ) { console.warn(`moinen-sync | scope ${name} dispose`, e); } }
        io.trace?.push({ kind: "scope.dispose", name });
      }
    };
    return sc;
  }

  function sceneGuard(sceneId) {
    const s = sceneId ?? io.sceneId?.() ?? null;
    return () => (io.sceneId?.() ?? null) === s;
  }

  return {
    scope, sceneGuard, latestOnly,
    refShared: (create, destroy, opts = {}) => refShared(create, destroy, { setTimer: io.setTimer, clearTimer: io.clearTimer, ...opts })
  };
}
