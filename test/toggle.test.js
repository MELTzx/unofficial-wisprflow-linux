"use strict";
/**
 * Tests: daemon toggle state machine (createDaemon with fake deps — no
 * display, mic, network, or D-Bus). Toggle semantics mirror what the GNOME
 * extension drives over ToggleDictation().
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { createDaemon } = require("../src/daemon");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CFG = {
  hotkey: "ctrl+alt+space", backend: "auto", audio: { source: "auto" },
  notify: false, inject_newline: false, max_rec_seconds: 60,
};

class FakeSource extends EventEmitter {
  constructor() { super(); this.started = 0; this.stopped = 0; }
  start() { this.started++; }
  stop() { this.stopped++; return Promise.resolve(); }
}

function fakeSession({ transcript = "toggle works", failWith = null, delayMs = 0 } = {}) {
  return async () => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (failWith) throw failWith;
    return {
      waitOpened: async () => {}, sendInit: async () => {}, sendAudio: async () => {},
      sendCommit: async () => {}, end: () => {},
      finalResult: { output: { plaintext: transcript }, status: 1 },
      _statusOnce: null,
    };
  };
}

function makeD(overrides = {}) {
  const sink = { lines: [], write(s) { this.lines.push(s); } };
  const status = require("../src/status").makeStatus({ notify: false }, { sink, notifier: async () => false });
  const injected = [];
  const d = createDaemon({
    cfg: { ...CFG, ...overrides.cfg },
    sessionFactory: overrides.sessionFactory || fakeSession(),
    audioOpener: overrides.audioOpener || (() => new FakeSource()),
    injectApi: overrides.injectApi || {
      inject: async (t) => { injected.push(t); return { backend: "fake", chars: t.length }; },
      shutdown: async () => {},
    },
    status, log: () => {},
    onTranscript: overrides.onTranscript,
    onError: overrides.onError,
  });
  return { d, sink, injected };
}


// hermetic token (never ride the real ~/.config token — it expired and broke the suite)
function seedFakeToken() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-toggle-test-"));
  process.env.WISPR_CLEANROOM_CONFIG = dir;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "test-user", exp: 4102444800 })}.sig`;
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({
    access_token: jwt, refresh_token: "fake-refresh", user_id: "test-user", email: "test@example.com",
  }));
  return dir;
}
seedFakeToken();

test("toggle: idle -> recording", async () => {
  const { d } = makeD();
  const r = await d.toggle();
  assert.deepStrictEqual(r, { status: "recording" });
  assert.strictEqual(d.state.mode, "recording");
  assert.strictEqual(d.state.source.started, 1);
});

test("toggle: recording -> done + transcript returned", async () => {
  const { d, injected } = makeD();
  await d.toggle();
  d.state.source.emit("chunk", Buffer.alloc(16000));
  const r = await d.toggle();
  assert.strictEqual(r.status, "done");
  assert.strictEqual(r.text, "toggle works");
  assert.deepStrictEqual(injected, ["toggle works"]);
  assert.strictEqual(d.state.mode, "idle");
});

test("toggle: no audio captured -> done with null text (not an error)", async () => {
  const { d } = makeD();
  await d.toggle();
  const r = await d.toggle();
  assert.deepStrictEqual(r, { status: "done", text: null });
  assert.strictEqual(d.state.mode, "idle");
});

test("toggle: third press during transcription echoes state", async () => {
  const { d } = makeD({ sessionFactory: fakeSession({ delayMs: 250 }) });
  await d.toggle();
  d.state.source.emit("chunk", Buffer.alloc(16000));
  const commitP = d.toggle(); // starts transcribing (does not resolve yet)
  const r3 = await d.toggle(); // arrives while transcribing
  assert.strictEqual(r3.status, "transcribing");
  const done = await commitP;
  assert.strictEqual(done.status, "done");
  assert.strictEqual(done.text, "toggle works");
});

test("toggle: auth failure rejects (extension shows re-login)", async () => {
  const { d } = makeD({ sessionFactory: fakeSession({ failWith: new Error("14 UNAUTHENTICATED: jwt expired") }) });
  await d.toggle();
  d.state.source.emit("chunk", Buffer.alloc(16000));
  await assert.rejects(() => d.toggle(), /UNAUTHENTICATED|re-login/i);
});

test("toggle: non-auth failure resolves done/null, daemon survives", async () => {
  const errors = [];
  const { d } = makeD({
    sessionFactory: fakeSession({ failWith: new Error("network unreachable") }),
    onError: (e) => errors.push(e.message),
  });
  await d.toggle();
  d.state.source.emit("chunk", Buffer.alloc(16000));
  const r = await d.toggle();
  assert.deepStrictEqual(r, { status: "done", text: null });
  assert.deepStrictEqual(errors, ["network unreachable"]);
  assert.strictEqual(d.state.mode, "idle");
  assert.strictEqual(d.state.stopped, false);
});

test("toggle: audio source failure -> idle with error field", async () => {
  const boom = () => ({ start() { throw new Error("arecord: device busy"); }, on() {}, stop() {} });
  const { d } = makeD({ audioOpener: boom });
  const r = await d.toggle();
  assert.strictEqual(r.status, "idle");
  assert.match(r.error, /arecord: device busy/);
});

test("toggle: inject returns transcript even with inject_noop api (Wayland mode shape)", async () => {
  // mirrors runDaemonWayland's noop injectApi: text must still come back
  const { d } = makeD({
    injectApi: { inject: async (t) => ({ backend: "gnome-extension", chars: t.length }), shutdown: async () => {} },
  });
  await d.toggle();
  d.state.source.emit("chunk", Buffer.alloc(16000));
  const r = await d.toggle();
  assert.strictEqual(r.text, "toggle works");
});

test("commit() resolves transcript string (D-Bus return contract)", async () => {
  const { d } = makeD();
  d.onHotkeyEvent({ state: "press" });
  d.state.source.emit("chunk", Buffer.alloc(16000));
  const text = await d.commit();
  assert.strictEqual(text, "toggle works");
});

test("toggle: onTranscript hook fires with inject result", async () => {
  const seen = [];
  const { d } = makeD({ onTranscript: (t, r) => seen.push([t, r.backend]) });
  await d.toggle();
  d.state.source.emit("chunk", Buffer.alloc(16000));
  await d.toggle();
  assert.deepStrictEqual(seen, [["toggle works", "fake"]]);
});
