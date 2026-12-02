// S2 `role`: which user holds a job, and which of that user's pages does it (sync-primitives.md §4 S2).
//
//   role.define(name, policy)     policy: "activeGM" | {designated: (user) => bool} | {sceneGM: sceneId | () => sceneId}
//                                 | {owner: () => userId} | (users) => User | userId | null
//   role.holder(name)             {userId} | null   (the same on every client that sees the same users)
//   role.isMineNow(name)          holder is me && page.actingNow()
//   role.isMine(name)             Promise: holder is me && await page.acting() (re-checked after the wait)
//   role.onChange(name, fn)       fn({userId, mine}) when the holder or "mine" changed; returns off()
//   role.duty(name, {run, catchUp})  -> {trigger(...args), stop()}
//       trigger(...args): queued; run(...args) only on the holder's acting page; resolves {ran, value}
//       catchUp(): queued on a page each time the role BECOMES its own (start-up included); MUST be idempotent
//   role.has(name)                defined?
//   role.refresh()                re-evaluate now (tests; Foundry re-evaluates on the hooks below and every tickMs)
//
// Policies:
//   activeGM    F1 [K] client/documents/collections/users.mjs:70-95: getDesignatedUser(u => u.active && u.isGM): the highest
//               role wins, ties go to the LOWEST id (String#compare, common/primitives/string.mjs:18). Re-implemented here over
//               io.users() so node tests run the same rule.
//   designated  the same rule with the caller's condition (always ANDed with u.active), e.g. TH's stage writer:
//               {designated: (u) => u.hasPermission("SETTINGS_MODIFY")}.
//   sceneGM     moinen-maps destruction/cinematic.mjs fallbackGM: the active GM when it views the scene, else the lowest-id GM
//               viewing it, else nobody (the duty waits; catchUp makes up for it).
//               Caveat F12 [K]: a page never learns its OWN user's other pages' viewed scene (isSelf returns early), and other
//               users see the scene of whichever of that user's pages reported last. Two pages of one GM on two scenes can
//               therefore disagree for a moment; keep sceneGM duties idempotent.
//   owner       moinen-maps presets/runtime.mjs: a given user, while active.
// Re-evaluated on userConnected, updateUser, canvasReady, a page change, and every tickMs (a viewed-scene change of another
// user has no hook in v14: users.mjs #handleUserActivity only re-renders the nav).

export const TICK_MS = 2000;

/** getDesignatedUser over a plain array (F1). */
export function designated(users, cond) {
  let best = null;
  for ( const u of users ?? [] ) {
    if ( !u || !cond(u) ) continue;
    if ( !best ) { best = u; continue; }
    const byRole = (Number(u.role) || 0) - (Number(best.role) || 0);
    const byId = best.id < u.id ? -1 : best.id > u.id ? 1 : 0;
    if ( (byRole || byId) > 0 ) best = u;
  }
  return best;
}

const idOf = (u) => (u == null ? null : typeof u === "string" ? u : (u.id ?? null));

/** The holder's user id under a policy, from a users array (pure). */
export function pickHolder(policy, users) {
  const list = [...(users ?? [])];
  const active = (id) => list.find((u) => u.id === id && u.active) ?? null;
  if ( policy === "activeGM" ) return idOf(designated(list, (u) => u.active && u.isGM));
  if ( typeof policy === "function" ) return idOf(policy(list));
  if ( policy && typeof policy === "object" ) {
    if ( typeof policy.designated === "function" ) return idOf(designated(list, (u) => u.active && policy.designated(u)));
    if ( "sceneGM" in policy ) {
      const scene = typeof policy.sceneGM === "function" ? policy.sceneGM() : policy.sceneGM;
      if ( !scene ) return null;
      const gm = designated(list, (u) => u.active && u.isGM);
      if ( gm && gm.viewedScene === scene ) return gm.id;
      return list.filter((u) => u.active && u.isGM && u.viewedScene === scene).map((u) => u.id).sort()[0] ?? null;
    }
    if ( typeof policy.owner === "function" ) return idOf(active(idOf(policy.owner())));
  }
  throw new Error(`moinen-sync: unknown role policy ${String(policy)}`);
}

export function createRoles({ io, page, tickMs = TICK_MS }) {
  const defs = new Map();   // name -> { policy, holder, mine, listeners:Set, duties:Set }
  const me = () => io.userId;
  const log = (kind, extra) => io.trace?.push({ page: page.id, kind: `role.${kind}`, ...extra });
  const def = (name) => {
    const d = defs.get(name);
    if ( !d ) throw new Error(`moinen-sync: role "${name}" is not defined`);
    return d;
  };
  const compute = (d) => { try { return pickHolder(d.policy, io.users()); } catch ( e ) { console.warn("moinen-sync | role policy", e); return null; } };

  function evaluate(name, d) {
    const holder = compute(d);
    const mine = holder !== null && holder === me() && page.actingNow();
    if ( holder === d.holder && mine === d.mine && d.known ) return;
    const became = mine && !d.mine;
    Object.assign(d, { holder, mine, known: true });
    log("change", { role: name, holder, mine });
    for ( const fn of [...d.listeners] ) { try { fn({ userId: holder, mine }); } catch ( e ) { console.warn("moinen-sync | role listener", e); } }
    if ( became ) for ( const duty of d.duties ) duty.becameMine();
  }
  const refresh = () => { for ( const [name, d] of defs ) evaluate(name, d); };

  page.onChange(refresh);
  for ( const h of ["userConnected", "updateUser", "canvasReady"] ) io.hooks?.on(h, refresh);
  let timer = null;
  const arm = () => { if ( tickMs > 0 ) timer = io.setTimer(() => { refresh(); arm(); }, tickMs); };
  arm();

  const roles = {
    define(name, policy) {
      pickHolder(policy, []);   // throws on an unknown policy shape
      defs.set(name, { policy, holder: null, mine: false, known: false, listeners: new Set(), duties: new Set() });
      evaluate(name, defs.get(name));
      return roles;
    },
    has(name) { return defs.has(name); },
    holder(name) { const h = compute(def(name)); return h ? { userId: h } : null; },
    holderId(name) { return compute(def(name)); },
    isMineNow(name) { return compute(def(name)) === me() && page.actingNow(); },
    async isMine(name) {
      if ( compute(def(name)) !== me() ) return false;
      if ( !(await page.acting()) ) return false;
      return compute(def(name)) === me();
    },
    onChange(name, fn) { const d = def(name); d.listeners.add(fn); return () => d.listeners.delete(fn); },
    refresh,
    stop() { if ( timer ) io.clearTimer(timer); },

    duty(name, { run, catchUp } = {}) {
      const d = def(name);
      let chain = Promise.resolve();
      const enqueue = (fn) => {
        const p = chain.then(fn);
        chain = p.catch((e) => console.warn(`moinen-sync | duty ${name}`, e));
        return p;
      };
      const duty = {
        becameMine() {
          if ( typeof catchUp !== "function" ) return;
          enqueue(async () => {
            if ( !(await roles.isMine(name)) ) return;   // lost it again while queued
            log("catchUp", { role: name });
            await catchUp();
          });
        },
        trigger(...args) {
          return enqueue(async () => {
            if ( !(await roles.isMine(name)) ) return { ran: false };
            log("run", { role: name });
            return { ran: true, value: await run?.(...args) };
          });
        },
        stop() { d.duties.delete(duty); }
      };
      d.duties.add(duty);
      if ( d.mine ) duty.becameMine();   // defined after the role was already ours
      return duty;
    }
  };
  return roles;
}
