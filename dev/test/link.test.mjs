// GMC-2: one reader for the relay link settings.
import test from "node:test";
import assert from "node:assert/strict";
import { install } from "./fake-foundry.mjs";

install(null);
const { LINK_SETTINGS, connectLink, pairingLink, readLink } = await import("../../scripts/link.mjs");

const set = (relayUrl, token, enabled = true) => install(null, {
  settings: { "gm-console.relayUrl": relayUrl, "gm-console.token": token, "gm-console.enabled": enabled }
});

test("storage keys of the link settings", () => {
  assert.deepEqual([...LINK_SETTINGS], ["gm-console.relayUrl", "gm-console.token", "gm-console.enabled"]);
});

test("normalised base, trimmed token, usable link", () => {
  set("  https://relay.example//  ", " tok ");
  assert.deepEqual(readLink(), { enabled: true, base: "https://relay.example", token: "tok", state: "" });
  assert.deepEqual(connectLink(), { base: "https://relay.example", token: "tok" });
  assert.deepEqual(pairingLink(), { base: "https://relay.example", token: "tok" });
});

test("no token: the pairing window still has the relay, the transport does not", () => {
  set("https://relay.example", "");
  assert.equal(readLink().state, "unpaired");
  assert.equal(connectLink(), null);
  assert.deepEqual(pairingLink(), { base: "https://relay.example", token: "" });
});

test("no URL: unconfigured, nothing to talk to", () => {
  set("   ", "tok");
  assert.equal(readLink().state, "unconfigured");
  assert.equal(connectLink(), null);
  assert.equal(pairingLink(), null);
});

test("switched off: not a problem to report, no transport link, pairing still works", () => {
  set("https://relay.example", "tok", false);
  assert.equal(readLink().state, "");
  assert.equal(connectLink(), null);
  assert.deepEqual(pairingLink(), { base: "https://relay.example", token: "tok" });
});
