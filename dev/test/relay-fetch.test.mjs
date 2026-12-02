// GMC-6 client side: query token until the relay says it reads the bearer header, then the header; back to
// the query form when a header call fails (a relay rolled back). Uses a stubbed fetch.
import test from "node:test";
import assert from "node:assert/strict";
import { _resetRelayAuth, relayFetch } from "../../scripts/relay-fetch.mjs";

const cfg = { base: "https://relay.example", token: "s3cret" };
let calls = [];
/** answer(url, init) -> {status, headers} | throws */
function stub(answer) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const auth = new Headers(init.headers ?? {}).get("Authorization");
    calls.push({ url, auth });
    const r = answer(url, init, auth);
    return new Response(r.body ?? "", { status: r.status ?? 200, headers: r.headers ?? {} });
  };
}
const NEW = (url, init, auth) => {
  const ok = auth === `Bearer ${cfg.token}` || new URL(url).searchParams.get("token") === cfg.token;
  return ok ? { status: 200, headers: { "X-GMC-Auth": "bearer" } } : { status: 401 };
};
const OLD = (url) => (new URL(url).searchParams.get("token") === cfg.token ? { status: 200 } : { status: 401 });

test("new relay: first call with the query token, later calls with the header only", async () => {
  _resetRelayAuth();
  stub(NEW);
  await relayFetch(cfg, "/api/ping");
  await relayFetch(cfg, "/api/log", {}, { limit: 5 });
  assert.equal(calls[0].url, "https://relay.example/api/ping?token=s3cret");
  assert.equal(calls[0].auth, null);
  assert.equal(calls[1].url, "https://relay.example/api/log?limit=5");
  assert.equal(calls[1].auth, "Bearer s3cret");
});

test("old relay: never learns, stays on the query token", async () => {
  _resetRelayAuth();
  stub(OLD);
  const r1 = await relayFetch(cfg, "/api/ping");
  const r2 = await relayFetch(cfg, "/api/state", { method: "POST", body: "{}" });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.ok(calls.every((c) => c.url.includes("token=s3cret") && !c.auth));
});

test("rolled back relay (401 on the header): retried once with the query token, which succeeds", async () => {
  _resetRelayAuth();
  stub(NEW);
  await relayFetch(cfg, "/api/ping");
  stub(OLD);
  const res = await relayFetch(cfg, "/api/ping");
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, "Bearer s3cret");
  assert.ok(calls[1].url.includes("token=s3cret"));
  // and stays on the query form afterwards
  await relayFetch(cfg, "/api/ping");
  assert.ok(calls[2].url.includes("token=s3cret") && !calls[2].auth);
});

test("rolled back relay behind CORS (preflight refused = TypeError): retried with the query token", async () => {
  _resetRelayAuth();
  stub(NEW);
  await relayFetch(cfg, "/api/ping");
  stub((url, init, auth) => { if ( auth ) throw new TypeError("Failed to fetch"); return OLD(url); });
  const res = await relayFetch(cfg, "/api/ping");
  assert.equal(res.status, 200);
});

test("a really rejected token still reads 401 (one retry, same answer)", async () => {
  _resetRelayAuth();
  stub(NEW);
  await relayFetch(cfg, "/api/ping");
  const bad = { ...cfg, token: "wrong" };
  const res = await relayFetch(bad, "/api/ping");
  assert.equal(res.status, 401);
});

test("a caller's abort is not retried", async () => {
  _resetRelayAuth();
  stub(NEW);
  await relayFetch(cfg, "/api/ping");
  globalThis.fetch = async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; };
  await assert.rejects(relayFetch(cfg, "/api/state", { signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("token: false sends no token at all", async () => {
  _resetRelayAuth();
  stub(NEW);
  await relayFetch(cfg, "/api/master/code", {}, { token: false });
  assert.equal(calls[0].url, "https://relay.example/api/master/code");
  assert.equal(calls[0].auth, null);
});
