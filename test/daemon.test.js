"use strict";
/**
 * Unit tests: daemon state machine (createDaemon with fake deps — no display,
 * no mic, no network). Covers press/release cycle, cap timer, auth failure.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { createDaemon, isAuthError } = require("../src/daemon");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CFG = {
  hotkey: "ctrl+alt+space", hotkey_mode: "hold", backend: "auto", audio: { source: "auto" },
  notify: false, inject_newline: false, max_rec_seconds: 60,
};

class FakeSource extends EventEmitter {
  constructor() { super(); this.started = 0; this.stopped = 0; this.kind = "fake"; }
  start() { this.started++; }
  stop() { this.stopped++; return Promise.resolve(); }
}

function fakeSession({ transcript = "hello world", failWith = null, delayMs = 0 } = {}) {
  return async () => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (failWith) throw failWith;
    return {
      waitOpened: async () => {},
      sendInit: async () => {},
      sendAudio: async () => {},
      sendCommit: async () => {},
      end: () => {},
      finalResult: { output: { plaintext: transcript }, status: 1 },
      _statusOnce: null,
    };
  };
}

function fakeInject(transcriptLog) {
  return {
    inject: async (text) => { transcriptLog.push(text); return { backend: "fake", chars: text.length }; },
    grabHotkey: async () => ({ ev: "grabbed" }),
    onHotkey: () => {},
    shutdown: async () => {},
  };
}


// hermetic token (audit lesson: never ride the real ~/.config token — the
// suite silently depended on it and broke the day it expired)
function seedFakeToken(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-daemon-test-"));
  const prev = process.env.WISPR_CLEANROOM_CONFIG;
  process.env.WISPR_CLEANROOM_CONFIG = dir;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "test-user", exp: 4102444800 })}.sig`;
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({
    access_token: jwt, refresh_token: "fake-refresh", user_id: "test-user", email: "test@example.com",
  }));
  t?.after(() => {
    if (prev === undefined) delete process.env.WISPR_CLEANROOM_CONFIG;
    else process.env.WISPR_CLEANROOM_CONFIG = prev;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function makeD(overrides = {}) {
  if (!process.env.WISPR_CLEANROOM_CONFIG?.includes("wispr-daemon-test-")) seedFakeToken();
  const sink = { lines: [], write(s) { this.lines.push(s); } };
  const status = require("../src/status").makeStatus({ notify: false }, { sink, notifier: async () => false });
  const injected = [];
  const deps = {
    cfg: { ...CFG, ...overrides.cfg },
    sessionFactory: overrides.sessionFactory || fakeSession(),
    audioOpener: overrides.audioOpener || (() => new FakeSource()),
    injectApi: overrides.injectApi || fakeInject(injected),
    status, log: () => {},
    onExit: overrides.onExit,
  };
  const d = createDaemon(deps);
  return { d, sink, injected, status };
}

test("press -> recording, release -> inject transcript", async () => {
  const { d, injected, sink } = makeD();
  d.onHotkeyEvent({ state: "press" });
  assert.strictEqual(d.state.mode, "recording");
  // simulate audio chunks
  d.state.source.emit("chunk", Buffer.alloc(16000));
  await d.onHotkeyEvent({ state: "release" });
  // commit is async; wait for it
  await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(injected, ["hello world"]);
  assert.strictEqual(d.state.mode, "idle");
  assert.match(sink.lines.join("\n"), /injected 11 chars/);
});

test("release with no audio -> no session, back to idle", async () => {
  const { d } = makeD();
  d.onHotkeyEvent({ state: "press" });
  d.onHotkeyEvent({ state: "release" });
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(d.state.mode, "idle");
});

test("max_rec_seconds auto-commits", async () => {
  const { d, injected } = makeD({ cfg: { max_rec_seconds: 0.05 } });
  d.onHotkeyEvent({ state: "press" });
  d.state.source.emit("chunk", Buffer.alloc(16000));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepStrictEqual(injected, ["hello world"]);
  assert.strictEqual(d.state.mode, "idle");
  assert.strictEqual(d.state.source, null);
});

test("expired/missing token -> ReLogin path: prints re-login, exits clean", async () => {
  let exited = null;
  const { d } = makeD({
    sessionFactory: async () => { throw Object.assign(new Error("14 UNAUTHENTICATED: jwt expired"), {}); },
    onExit: (code) => { exited = code; },
  });
  d.onHotkeyEvent({ state: "press" });
  d.state.source.emit("chunk", Buffer.alloc(16000));
  await d.onHotkeyEvent({ state: "release" });
  for (let i = 0; i < 100 && exited === null; i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(exited, 0);
});

test("non-auth session failure -> error status, daemon survives", async () => {
  const { d } = makeD({ sessionFactory: fakeSession({ failWith: new Error("network unreachable") }) });
  d.onHotkeyEvent({ state: "press" });
  d.state.source.emit("chunk", Buffer.alloc(16000));
  d.onHotkeyEvent({ state: "release" });
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(d.state.mode, "idle");
  assert.strictEqual(d.state.stopped, false); // still alive
});

test("isAuthError heuristics", () => {
  assert.ok(isAuthError(new Error("14 UNAUTHENTICATED: token expired")));
  assert.ok(isAuthError(new Error("stream closed (16): jwt")));
  assert.ok(isAuthError(new Error("HTTP 401 unauthorized")));
  assert.ok(!isAuthError(new Error("network unreachable")));
  assert.ok(!isAuthError(new Error("code 13 internal")));
  // a transcript legitimately containing '16' must not trip it
  assert.ok(!isAuthError(new Error("audio buffer 16000 bytes dropped")));
});

test("double press ignored; commit before press ignored", async () => {
  const { d } = makeD();
  d.onHotkeyEvent({ state: "release" }); // idle commit: no-op
  d.onHotkeyEvent({ state: "press" });
  d.onHotkeyEvent({ state: "press" }); // second press: ignored
  assert.strictEqual(d.state.mode, "recording");
  d.onHotkeyEvent({ state: "release" });
  await new Promise((r) => setTimeout(r, 30));
});

// --- hotkey_mode: toggle (default) --------------------------------------

test("toggle mode (default cfg): press -> recording, second press -> inject transcript", async () => {
  // CFG above pins hold for the legacy tests; undefined overrides it and
  // faithfully exercises the "key absent" path (config default is toggle)
  const { d, injected, sink } = makeD({ cfg: { hotkey_mode: undefined } });
  d.onHotkeyEvent({ state: "press" });
  assert.strictEqual(d.state.mode, "recording");
  d.state.source.emit("chunk", Buffer.alloc(16000));
  d.onHotkeyEvent({ state: "press" }); // second press commits
  await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(injected, ["hello world"]);
  assert.strictEqual(d.state.mode, "idle");
  assert.match(sink.lines.join("\n"), /injected 11 chars/);
});

test("toggle mode: release events are ignored", async () => {
  const { d, injected } = makeD({ cfg: { hotkey_mode: undefined } });
  d.onHotkeyEvent({ state: "press" });
  d.state.source.emit("chunk", Buffer.alloc(16000));
  d.onHotkeyEvent({ state: "release" }); // must NOT commit
  await new Promise((r) => setTimeout(r, 80));
  assert.deepStrictEqual(injected, []); // nothing injected
  assert.strictEqual(d.state.mode, "recording"); // still recording
  d.state.source.stop().catch(() => {});
});

test("toggle mode: explicit \"toggle\" behaves the same as default", async () => {
  const { d } = makeD({ cfg: { hotkey_mode: "toggle" } });
  d.onHotkeyEvent({ state: "press" });
  assert.strictEqual(d.state.mode, "recording");
});

test("hold mode regression: press records, release commits", async () => {
  const { d, injected } = makeD({ cfg: { hotkey_mode: "hold" } });
  d.onHotkeyEvent({ state: "press" });
  assert.strictEqual(d.state.mode, "recording");
  d.state.source.emit("chunk", Buffer.alloc(16000));
  d.onHotkeyEvent({ state: "release" });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(injected, ["hello world"]);
  assert.strictEqual(d.state.mode, "idle");
});
