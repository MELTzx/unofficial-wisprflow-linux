"use strict";
/**
 * Tests for the session D-Bus service (src/dbus.js).
 *
 * Two layers:
 *  1. mock-bus unit tests — WisprCleanroomInterface behavior with a fake
 *     daemonApi, no real D-Bus at all (validate $methods/$properties shape,
 *     ToggleDictation mapping, DBusError classification).
 *  2. real-bus integration — ONLY if dbus-daemon is installed: private bus,
 *     startDbusService + gdbus introspect/call/Get, exactly the commands the
 *     on-box checklist uses. Skips gracefully otherwise.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dbus = require("dbus-next");
const {
  WisprCleanroomInterface, startDbusService, BUS_NAME, OBJECT_PATH, IFACE_NAME,
} = require("../src/dbus");

// ---------- layer 1: mock bus, no daemon ----------

function fakeDaemon() {
  const d = {
    state: { mode: "idle" },
    toggle: async () => {
      if (d.state.mode === "idle") { d.state.mode = "recording"; return { status: "recording" }; }
      if (d.state.mode === "recording") { d.state.mode = "idle"; return { status: "done", text: "hi there" }; }
      return { status: d.state.mode };
    },
  };
  return d;
}

test("interface member registration (dbus-next configureMembers)", () => {
  const proto = WisprCleanroomInterface.prototype;
  assert.deepStrictEqual(Object.keys(proto.$methods), ["ToggleDictation", "RenewToken", "TokenInfo"]);
  assert.deepStrictEqual(Object.keys(proto.$properties), ["Status"]);
  assert.deepStrictEqual(Object.keys(proto.$signals), ["Fail", "StateChanged", "Level"]);
  assert.strictEqual(proto.$methods.ToggleDictation.outSignature, "ss");
  assert.strictEqual(proto.$methods.RenewToken.outSignature, "s");
  assert.strictEqual(proto.$methods.TokenInfo.outSignature, "s");
  assert.strictEqual(proto.$properties.Status.access, "read");
  assert.strictEqual(proto.$signals.Fail.signature, "s");
  assert.strictEqual(proto.$signals.StateChanged.signature, "s");
  assert.strictEqual(proto.$signals.Level.signature, "d");
});

// ---------- M7: RenewToken / TokenInfo ----------

test("RenewToken returns the daemon's status string", async () => {
  let calls = 0;
  const d = fakeDaemon();
  d.renewToken = async () => { calls++; return "renewed"; };
  const iface = new WisprCleanroomInterface(d);
  assert.strictEqual(await iface.RenewToken(), "renewed");
  assert.strictEqual(calls, 1);
});

test("RenewToken reports not-needed / failed verbatim", async () => {
  const d = fakeDaemon();
  d.renewToken = async () => "not-needed";
  const iface = new WisprCleanroomInterface(d);
  assert.strictEqual(await iface.RenewToken(), "not-needed");
  d.renewToken = async () => "failed: server refused";
  assert.strictEqual(await iface.RenewToken(), "failed: server refused");
});

test("RenewToken errors map to BUSNAME.Error DBusError", async () => {
  const d = fakeDaemon();
  d.renewToken = async () => { throw new Error("boom"); };
  const iface = new WisprCleanroomInterface(d);
  await assert.rejects(() => iface.RenewToken(), (e) => {
    assert.strictEqual(e.type, `${BUS_NAME}.Error`);
    assert.match(e.message, /boom/);
    return true;
  });
});

test("TokenInfo returns metadata without token material", () => {
  const d = fakeDaemon();
  d.tokenInfo = () => "ok 2026-11-29T04:54:05.000Z angap92@gmail.com";
  const iface = new WisprCleanroomInterface(d);
  assert.strictEqual(iface.TokenInfo(), "ok 2026-11-29T04:54:05.000Z angap92@gmail.com");
  // missing support on the daemon side -> clean DBusError, not a crash
  const iface2 = new WisprCleanroomInterface(fakeDaemon());
  assert.throws(() => iface2.TokenInfo(), (e) => e.type === `${BUS_NAME}.Error`);
});

test("ToggleDictation maps idle->recording, recording->done+text", async () => {
  const d = fakeDaemon();
  const iface = new WisprCleanroomInterface(d);
  assert.deepStrictEqual(await iface.ToggleDictation(), ["recording", ""]);
  assert.deepStrictEqual(await iface.ToggleDictation(), ["done", "hi there"]);
  assert.strictEqual(iface.Status, "idle");
});

test("Status property tracks daemon state", () => {
  const d = fakeDaemon();
  const iface = new WisprCleanroomInterface(d);
  assert.strictEqual(iface.Status, "idle");
  d.state.mode = "recording";
  assert.strictEqual(iface.Status, "recording");
  d.state.mode = "transcribing";
  assert.strictEqual(iface.Status, "transcribing");
});

test("auth failure -> dev.bravix.WisprCleanroom.Relogin DBusError", async () => {
  const d = { state: { mode: "recording" }, toggle: async () => { throw new Error("re-login required: access token missing or expired"); } };
  const iface = new WisprCleanroomInterface(d);
  await assert.rejects(() => iface.ToggleDictation(), (e) => {
    assert.strictEqual(e.name, "DBusError");
    assert.strictEqual(e.type, `${BUS_NAME}.Relogin`);
    return true;
  });
});

test("non-auth failure -> dev.bravix.WisprCleanroom.Error + onFatal not fatal", async () => {
  let fatalCalls = 0;
  const d = { state: { mode: "recording" }, toggle: async () => { throw new Error("network unreachable"); } };
  const iface = new WisprCleanroomInterface(d, { onFatal: () => fatalCalls++ });
  await assert.rejects(() => iface.ToggleDictation(), (e) => {
    assert.strictEqual(e.type, `${BUS_NAME}.Error`);
    return true;
  });
  assert.strictEqual(fatalCalls, 1); // hook fired (daemon decides exit vs live)
});

test("done with no transcript -> ('done','') not an error", async () => {
  const d = { state: { mode: "recording" }, toggle: async () => ({ status: "done", text: null }) };
  const iface = new WisprCleanroomInterface(d);
  assert.deepStrictEqual(await iface.ToggleDictation(), ["done", ""]);
});

// ---------- signals: StateChanged / Level (M5 recording pill) ----------

test("emitState/emitLevel drive $emitter (mock bus)", () => {
  const iface = new WisprCleanroomInterface(fakeDaemon());
  const states = [];
  const levels = [];
  iface.$emitter.on("signal", (options, result) => {
    if (options.name === "StateChanged") states.push(result);
    else if (options.name === "Level") levels.push(result);
  });
  iface.emitState("recording");
  iface.emitState("transcribing");
  iface.emitState("idle");
  assert.deepStrictEqual(states, ["recording", "transcribing", "idle"]);
  iface.emitLevel(0.5);
  assert.deepStrictEqual(levels, [0.5]); // rate limiting covered below
});

test("emitLevel throttles to ~20Hz with peak-hold (bursts fold to their max)", async () => {
  const iface = new WisprCleanroomInterface(fakeDaemon());
  const levels = [];
  iface.$emitter.on("signal", (options, result) => { if (options.name === "Level") levels.push(result); });
  // burst within one throttle window: loudest frame must survive
  iface.emitLevel(0.3);
  iface.emitLevel(0.9);
  iface.emitLevel(0.5);
  assert.deepStrictEqual(levels, [0.3], "first call flushes immediately");
  await new Promise((r) => setTimeout(r, 55)); // past the 50ms window
  iface.emitLevel(0.2);
  assert.deepStrictEqual(levels, [0.3, 0.9], "burst folded to its max (0.9)");
  // the fresh call after the window flushes immediately at its own value
  await new Promise((r) => setTimeout(r, 55));
  iface.emitLevel(0.2);
  assert.deepStrictEqual(levels, [0.3, 0.9, 0.2]);
});

test("daemon hooks emit the full StateChanged sequence on a toggle cycle", async () => {
  // in-process integration: real createDaemon + real audio file source
  // (unpaced) + interface, driven through toggle() — proves the daemon ->
  // emitState wiring without a bus. Isolated config dir (fake far-future
  // JWT) so commit()'s token check passes WITHOUT touching the real
  // ~/.config token or the network.
  const os = require("node:os");
  const { createDaemon } = require("../src/daemon");
  const { makeStatus } = require("../src/status");
  const iface = new WisprCleanroomInterface({ state: { mode: "idle" }, toggle: async () => ({}) });
  const states = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-pill-states-"));
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  fs.writeFileSync(path.join(dir, "auth.json"),
    JSON.stringify({ access_token: `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "t", exp: 4102444800 })}.sig`, user_id: "t" }));
  const pcm = path.join(dir, "u.pcm");
  fs.writeFileSync(pcm, Buffer.alloc(32000)); // 1s silence
  const prevCfgEnv = process.env.WISPR_CLEANROOM_CONFIG;
  process.env.WISPR_CLEANROOM_CONFIG = dir;
  const sink = { lines: [], write(s) { this.lines.push(s); } };
  const d = createDaemon({
    cfg: { hotkey: "ctrl+alt+space", audio: { source: `file:${pcm}` }, notify: false,
      inject_newline: false, max_rec_seconds: 30 },
    sessionFactory: async () => ({
      waitOpened: async () => {}, sendInit: async () => {}, sendAudio: async () => {},
      sendCommit: async () => {}, end: () => {},
      finalResult: { output: { plaintext: "pill works" }, status: 1 },
      _statusOnce: null,
    }),
    audioOpener: (s) => require("../src/audio").openAudioSource(s),
    injectApi: { inject: async (t) => ({ backend: "fake", chars: t.length }), shutdown: async () => {} },
    status: makeStatus({ notify: false }, { sink, notifier: async () => false }),
    log: () => {},
    onStateChange: (s) => iface.emitState(s),
    onLevel: (v) => iface.emitLevel(v),
  });
  iface.$emitter.on("signal", (options, result) => {
    if (options.name === "StateChanged") states.push(result);
  });
  try {
    const r1 = await d.toggle();
    assert.strictEqual(r1.status, "recording");
    await new Promise((r) => setTimeout(r, 100)); // unpaced file source flushes
    const r2 = await d.toggle();
    assert.strictEqual(r2.status, "done");
    assert.strictEqual(d.state.mode, "idle");
    assert.deepStrictEqual(states, ["recording", "transcribing", "idle"]);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.WISPR_CLEANROOM_CONFIG;
    else process.env.WISPR_CLEANROOM_CONFIG = prevCfgEnv;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ---------- layer 2: real private bus (skips without dbus-daemon) ----------

/**
 * Start a private session bus; returns { addr, pid, kill }.
 * dbus-daemon keeps running after its socket dir is deleted, so tests MUST
 * kill it in t.after() — otherwise every run leaks a daemon (~86 had
 * accumulated before this helper existed).
 */
function startBusDaemon(sock) {
  const r = spawnSync("dbus-daemon",
    ["--session", "--print-address=1", "--print-pid=2", "--fork", `--address=unix:path=${sock}`],
    { encoding: "utf8", timeout: 10000 });
  if (!fs.existsSync(sock)) throw new Error(`private dbus-daemon failed to start: ${r.stderr}`);
  const pid = parseInt(r.stderr.trim().split("\n").pop(), 10);
  return {
    addr: `unix:path=${sock}`,
    kill: () => { if (Number.isFinite(pid)) { try { process.kill(pid, "SIGTERM"); } catch {} } },
  };
}

function haveDbusDaemon() {
  return spawnSync("which", ["dbus-daemon"], { encoding: "utf8" }).status === 0;
}

/** async gdbus runner — MUST NOT use spawnSync here: a sync wait blocks the
 *  event loop and the in-process service can never reply (deadlock). */
function gdbusAsync(args, env, timeoutMs) {
  return new Promise((resolve) => {
    const p = spawn("gdbus", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, timeoutMs);
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", (e) => { clearTimeout(t); resolve({ status: 1, stdout: out, stderr: String(e) }); });
    p.on("close", (code) => { clearTimeout(t); resolve({ status: code ?? 1, stdout: out, stderr: err }); });
  });
}

test("integration: startDbusService on a private bus, driven by a second client + gdbus", { timeout: 30000 }, async (t) => {
  if (!haveDbusDaemon()) { t.skip("dbus-daemon not installed"); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-dbus-it-"));
  const busd = startBusDaemon(path.join(dir, "bus"));
  // teardown order matters: disconnect clients -> stop service (releaseName)
  // -> kill the bus daemon. releaseName on an already-dead bus never gets a
  // reply, so stop() is guarded with a timeout race.
  let svc = null, bus = null;
  t.after(async () => {
    if (svc) await Promise.race([svc.stop(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
    if (bus) { try { bus.disconnect(); } catch {} }
    busd.kill();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const addr = busd.addr;

  // service side
  svc = await startDbusService({
    daemonApi: fakeDaemon(),
    sessionFactory: () => dbus.sessionBus({ busAddress: addr }),
    log: () => {},
  });

  // client side (same bus, second connection)
  bus = dbus.sessionBus({ busAddress: addr });
  const obj = await bus.getProxyObject(BUS_NAME, OBJECT_PATH);
  const iface = obj.getInterface(IFACE_NAME);

  // M5: subscribe to the pill signals up front (must be before the calls —
  // dbus-daemon routes signals only to match rules added beforehand)
  const stateEvents = [];
  const levelEvents = [];
  iface.on("StateChanged", (s) => stateEvents.push(s));
  iface.on("Level", (v) => levelEvents.push(v));

  const r1 = await iface.ToggleDictation();
  assert.deepStrictEqual(r1, ["recording", ""]);
  const r2 = await iface.ToggleDictation();
  assert.deepStrictEqual(r2, ["done", "hi there"]);
  const props = obj.getInterface("org.freedesktop.DBus.Properties");
  const st = await props.Get(IFACE_NAME, "Status");
  assert.strictEqual(st.value, "idle");

  // M5: the pill signals must have crossed the real bus. The fake daemon
  // never emits them itself — poke the service-side interface directly.
  svc.iface.emitState("recording");
  svc.iface.emitLevel(0.42);
  await new Promise((r) => setTimeout(r, 300)); // let the signals round-trip
  assert.deepStrictEqual(stateEvents, ["recording"]);
  assert.deepStrictEqual(levelEvents, [0.42]);

  // and via gdbus — the exact surface the on-box checklist exercises.
  // spawn (async) so the service connection can reply while gdbus runs.
  const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: addr };
  const intro = await gdbusAsync(["introspect", "--session", "--dest", BUS_NAME,
    "--object-path", OBJECT_PATH], env, 10000);
  assert.strictEqual(intro.status, 0, `gdbus introspect failed: ${intro.stderr}`);
  assert.match(intro.stdout, /ToggleDictation/);
  assert.match(intro.stdout, /readonly s Status = 'idle'/);
  const call = await gdbusAsync(["call", "--session", "--dest", BUS_NAME,
    "--object-path", OBJECT_PATH, "--method", `${IFACE_NAME}.ToggleDictation`],
    env, 15000);
  assert.strictEqual(call.status, 0, `gdbus call failed: ${call.stderr}`);
  assert.match(call.stdout, /\('recording', ''\)/);
});

test("integration: second daemon on the same bus is rejected", { timeout: 30000 }, async (t) => {
  if (!haveDbusDaemon()) { t.skip("dbus-daemon not installed"); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-dbus-it2-"));
  const busd = startBusDaemon(path.join(dir, "bus"));
  let first = null;
  t.after(async () => {
    if (first) await Promise.race([first.stop(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
    busd.kill();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const addr = busd.addr;
  const mk = () => startDbusService({
    daemonApi: fakeDaemon(),
    sessionFactory: () => dbus.sessionBus({ busAddress: addr }),
    log: () => {},
  });
  first = await mk();
  await assert.rejects(() => mk(), /already owns|EXISTS|ALREADY_OWNER/i);
});

test("integration: RenewToken + TokenInfo over a private bus (gdbus)", { timeout: 30000 }, async (t) => {
  if (!haveDbusDaemon()) { t.skip("dbus-daemon not installed"); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-dbus-m7-"));
  const busd = startBusDaemon(path.join(dir, "bus"));
  let svc = null;
  t.after(async () => {
    if (svc) await Promise.race([svc.stop(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
    busd.kill();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const addr = busd.addr;
  const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: addr };

  const d = fakeDaemon();
  d.tokenInfo = () => "ok 2027-01-01T00:00:00.000Z test@example.com";
  d.renewToken = async () => "not-needed";
  svc = await startDbusService({ daemonApi: d, sessionFactory: () => dbus.sessionBus({ busAddress: addr }), log: () => {} });

  const intro = await gdbusAsync(["introspect", "--session", "--dest", BUS_NAME,
    "--object-path", OBJECT_PATH], env, 10000);
  assert.strictEqual(intro.status, 0, `introspect failed: ${intro.stderr}`);
  assert.match(intro.stdout, /RenewToken/);
  assert.match(intro.stdout, /TokenInfo/);

  const info = await gdbusAsync(["call", "--session", "--dest", BUS_NAME,
    "--object-path", OBJECT_PATH, "--method", `${IFACE_NAME}.TokenInfo`], env, 10000);
  assert.strictEqual(info.status, 0, `TokenInfo failed: ${info.stderr}`);
  assert.match(info.stdout, /test@example\.com/);

  const renew = await gdbusAsync(["call", "--session", "--dest", BUS_NAME,
    "--object-path", OBJECT_PATH, "--method", `${IFACE_NAME}.RenewToken`], env, 10000);
  assert.strictEqual(renew.status, 0, `RenewToken failed: ${renew.stderr}`);
  assert.match(renew.stdout, /\('not-needed',?\)/);
});
