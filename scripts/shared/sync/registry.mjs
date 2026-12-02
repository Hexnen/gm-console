// Which copy of the library a page runs (sync-primitives.md §4 "Rejestr wersji na stronie"; the LETR rule, letters/registry.mjs).
// Pure: no Foundry. Every module carries its own copy in scripts/shared/sync/; S1 and the trace ring are page-global, so ONE copy
// must run them. The rule, the same on every seat:
//   1. chosen after Foundry's "init" (every active module's esmodules are loaded by then), never by whoever called first;
//   2. the highest VERSION wins; between equal VERSIONs the more recently stamped content (stamp.at), then the lowest module id
//      (content only: every seat that loaded the same files runs the same copy);
//   3. S1's channel is the socket of ONE carrier module: the lowest id among the modules that carry a copy AND have
//      "socket": true. Every seat has the same active modules (world-level), so every seat picks the same carrier [W].

export function cmpVer(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for ( let i = 0; i < Math.max(3, pa.length, pb.length); i++ ) if ( (pa[i] || 0) !== (pb[i] || 0) ) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

/** The module a copy came from (its URL holds modules/<id>/scripts/shared/sync/), else null. */
export function moduleOf(base) {
  const m = /\/modules\/([^/]+)\/scripts\/shared\/sync\/?$/.exec(String(base ?? "").replace(/[?#].*$/, ""));
  return m ? decodeURIComponent(m[1]) : null;
}

/** Copies in rule order, the winner first. A copy: {version, stamp: {hash, at}, base, module}. */
export function ranked(copies) {
  return (copies ?? []).slice().sort((a, b) => cmpVer(b.version, a.version)
    || String(b.stamp?.at ?? "").localeCompare(String(a.stamp?.at ?? ""))
    || String(a.module ?? "~").localeCompare(String(b.module ?? "~"))
    || String(a.base).localeCompare(String(b.base)));
}

export function chooseCopy(copies) {
  const r = ranked(copies), best = r[0] ?? null;
  if ( !best ) return { best: null, why: "none", warn: null };
  const other = r[1];
  const twin = r.find((c) => c !== best && cmpVer(c.version, best.version) === 0 && c.stamp?.hash && best.stamp?.hash && c.stamp.hash !== best.stamp.hash);
  const why = !other ? "only copy" : cmpVer(best.version, other.version) > 0 ? "highest version" : twin ? "same version, more recently stamped" : "same content";
  return { best, why, warn: twin ? `two copies of moinen-sync ${best.version} differ; using the more recently stamped one (${best.module ?? best.base}). Bump VERSION when the library changes.` : null };
}

/** The carrier module of S1: the lowest id among `ids` for which hasSocket(id) is true, else null. */
export function carrierOf(ids, hasSocket) {
  return [...new Set(ids ?? [])].filter((id) => id && hasSocket(id)).sort()[0] ?? null;
}
