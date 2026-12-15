// GMC-6 relay side, against real relay processes: the relay in this tree ("new") and the last one from before
// the bearer header ("old", from `git show ${OLD_RELAY}:relay/...`). Pinned, not HEAD: once GMC-6 itself was
// committed HEAD *was* the bearer relay and the "header only is refused" case failed (bughunt 6 GC-1). Each runs on a free 127.0.0.1 port with a throwaway
// GMC_STATE_DIR and a pinned throwaway GMC_TOKEN, so nothing touches real state. Covers all four pairings:
// new/old module fetch x new/old relay.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { _resetRelayAuth, relayFetch } from "../../scripts/relay-fetch.mjs";

/** The commit just before GMC-6 (318d525) added `Authorization: Bearer` to the relay. */
const OLD_RELAY = "318d525^";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TOKEN = randomBytes(12).toString("hex");
const scratch = mkdtempSync(join(tmpdir(), "gmc-relay-test-"));
const relays = {};

const freePort = () => new Promise((ok, fail) => {
  const s = createServer();
  s.once("error", fail);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); });
});

async function start(name, dir) {
  const port = await freePort();
  const stateDir = join(scratch, `${name}-state`);
  mkdirSync(stateDir, { recursive: true });
  const child = spawn(process.execPath, [join(dir, "server.mjs")], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", GMC_TOKEN: TOKEN, GMC_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  for ( let i = 0; i < 100; i++ ) {
    try { await fetch(`${base}/api/ping`); return { child, base, out: () => out }; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`${name} relay did not start: ${out}`);
}

before(async () => {
  relays.new = await start("new", join(ROOT, "relay"));
  try {
    const oldDir = join(scratch, "old-relay");
    mkdirSync(oldDir, { recursive: true });
    for ( const f of ["server.mjs", "auth.mjs", "state-dir.mjs"] ) {
      writeFileSync(join(oldDir, f), execFileSync("git", ["show", `${OLD_RELAY}:relay/${f}`], { cwd: ROOT }));
    }
    relays.old = await start("old", oldDir);
  } catch ( e ) {
    relays.oldError = e;
  }
});

after(() => {
  for ( const r of [relays.new, relays.old] ) r?.child.kill();
  rmSync(scratch, { recursive: true, force: true });
});

const get = (r, path, headers = {}) => fetch(`${r.base}${path}`, { headers });

test("new relay: query token, bearer header, header wins, bad header refused", async () => {
  const r = relays.new;
  assert.equal((await get(r, `/api/ping?token=${TOKEN}`)).status, 200);
  const h = await get(r, "/api/ping", { Authorization: `Bearer ${TOKEN}` });
  assert.equal(h.status, 200);
  assert.equal((await h.json()).level, "master");
  assert.equal((await get(r, `/api/ping?token=${TOKEN}`, { Authorization: "Bearer nope" })).status, 401);
  assert.equal((await get(r, "/api/ping", { Authorization: "Bearer nope" })).status, 401);
  assert.equal((await get(r, `/api/ping?token=${TOKEN}`, { Authorization: "Basic abc" })).status, 200, "a non-bearer header is ignored");
  assert.equal((await get(r, "/api/ping")).status, 401);
});

test("new relay: X-GMC-Auth only on authorised answers, exposed to CORS", async () => {
  const r = relays.new;
  const ok = await get(r, "/api/ping", { Authorization: `Bearer ${TOKEN}`, Origin: "https://foundry.example" });
  assert.equal(ok.headers.get("x-gmc-auth"), "bearer");
  assert.match(ok.headers.get("access-control-expose-headers") ?? "", /X-GMC-Auth/i);
  assert.match(ok.headers.get("access-control-allow-headers") ?? "", /Authorization/i);
  const bad = await get(r, "/api/ping", { Authorization: "Bearer nope", Origin: "https://foundry.example" });
  assert.equal(bad.headers.get("x-gmc-auth"), null);
  assert.equal(bad.headers.get("access-control-allow-origin"), null);
});

test("new relay: preflight for a header call is approved; plain unauthenticated preflight is not", async () => {
  const r = relays.new;
  const pre = await fetch(`${r.base}/api/state`, { method: "OPTIONS", headers: {
    Origin: "https://foundry.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "https://foundry.example");
  const plain = await fetch(`${r.base}/api/state`, { method: "OPTIONS", headers: {
    Origin: "https://foundry.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  assert.equal(plain.headers.get("access-control-allow-origin"), null);
  // the bootstrap code route keeps its own rule (no CORS unless GMC_OPEN_CLAIM)
  const code = await fetch(`${r.base}/api/master/code`, { method: "OPTIONS", headers: {
    Origin: "https://foundry.example", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" } });
  assert.equal(code.headers.get("access-control-allow-origin"), null);
});

test("new relay: a POST body authorised by the header (readBody re-check)", async () => {
  const r = relays.new;
  const res = await fetch(`${r.base}/api/state`, { method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ boards: [], seq: 1, gen: "t" }) });
  assert.notEqual(res.status, 401);
  assert.notEqual(res.status, 403);
});

test("new relay: the SSE stream still takes the query token", async () => {
  const r = relays.new;
  const ctl = new AbortController();
  const res = await fetch(`${r.base}/api/events?role=pad&token=${TOKEN}`, { signal: ctl.signal });
  assert.equal(res.status, 200);
  ctl.abort();
});

test("module fetch (new client) against the new relay: query once, then header", async () => {
  _resetRelayAuth();
  const cfg = { base: relays.new.base, token: TOKEN };
  assert.equal((await relayFetch(cfg, "/api/ping")).status, 200);
  assert.equal((await relayFetch(cfg, "/api/log", {}, { limit: 3 })).status, 200);
  assert.equal((await relayFetch({ ...cfg, token: "nope" }, "/api/ping")).status, 401);
});

test("old relay (pre-GMC-6): header only is refused, which is why the client starts with the query token", async (t) => {
  if ( !relays.old ) return t.skip(`old relay unavailable: ${relays.oldError?.message}`);
  assert.equal((await get(relays.old, "/api/ping", { Authorization: `Bearer ${TOKEN}` })).status, 401);
  assert.equal((await get(relays.old, `/api/ping?token=${TOKEN}`)).status, 200);
});

test("module fetch (new client) against the old relay: stays on the query token and works", async (t) => {
  if ( !relays.old ) return t.skip("old relay unavailable");
  _resetRelayAuth();
  const cfg = { base: relays.old.base, token: TOKEN };
  for ( let i = 0; i < 3; i++ ) assert.equal((await relayFetch(cfg, "/api/ping")).status, 200);
  assert.equal((await relayFetch(cfg, "/api/log", {}, { limit: 3 })).status, 200);
});

test("old client form (query token, as every released module and tablet page) against the new relay", async () => {
  const r = relays.new;
  assert.equal((await get(r, `/api/ping?token=${TOKEN}`)).status, 200);
  const res = await fetch(`${r.base}/api/log?token=${TOKEN}&limit=2`);
  assert.equal(res.status, 200);
});
