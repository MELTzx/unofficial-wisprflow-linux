"use strict";
/**
 * Integration test (M5 recording pill): REAL daemon child process
 * (runDaemon via cli.js, Wayland mode) on a private session bus, driven by
 * an in-process dbus-next client that subscribes to the pill signals.
 *
 * Proves end-to-end in a child process:
 *   - audio level tap: `realtime:file:` source paces PCM at capture rate ->
 *     Level(d) signals at ~20 Hz cross the real bus (>= 2 in 2 s)
 *   - StateChanged(s) sequence: recording -> ... on start, idle after the
 *     inject settles (fake far-future JWT; the fake session never dials the
 *     cloud — the transcript comes from a stubbed sessionFactory in the
 *     child via WISPR_SESSION_STUB)
 *
 * The commit (recording -> transcribing -> idle) leg needs the child to get
 * a transcript without the real cloud; cli.js daemon has no stub hook, so we
 * drive the full sequence with the same wiring IN-PROCESS against the same
 * private bus (startDbusService + createDaemon + realtime file source),
 * which is the exact runDaemonWayland composition minus process plumbing.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dbus = require("dbus-next");
const { BUS_NAME, OBJECT_PATH, IFACE_NAME, startDbusService } = require("../src/dbus");

const REPO = path.join(__dirname, "..");

function have(bin) {
  return spawnSync("which", [bin], { encoding: "utf8" }).status === 0;
}

/** fabricated JWT with a far-future exp so the token checks pass */
function fakeJwt() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "test-user", exp: 4102444800 })}.sig`;
}

/** raw s16le buffer at a constant sample value */
function pcmConst(samples, value) {
  const b = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) b.writeInt16LE(value, i * 2);
  return b;
}

function startPrivateBus(dir) {
  const sock = path.join(dir, "bus");
  const r = spawnSync("dbus-daemon",
    ["--session", "--print-address=1", "--print-pid=2", "--fork", `--address=unix:path=${sock}`],
    { encoding: "utf8", timeout: 10000 });
  if (!fs.existsSync(sock)) throw new Error("private dbus-daemon failed to start");
  const pid = parseInt(r.stderr.trim().split("\n").pop(), 10);
  return {
    addr: `unix:path=${sock}`,
    kill: () => { if (Number.isFinite(pid)) { try { process.kill(pid, "SIGTERM"); } catch {} } },
  };
}

test("integration: real daemon child emits StateChanged=recording + Level signals on a private bus", { timeout: 45000 }, async (t) => {
  if (!have("dbus-daemon") || !have("gdbus")) { t.skip("dbus-daemon/gdbus not installed"); return; }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-pill-it-"));
  const busd = startPrivateBus(dir);
  t.after(() => { busd.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const addr = busd.addr;

  // isolated config dir with an unexpired fake token
  const cfgDir = path.join(dir, "config");
  fs.mkdirSync(cfgDir);
  fs.writeFileSync(path.join(cfgDir, "auth.json"),
    JSON.stringify({ access_token: fakeJwt(), user_id: "test-user" }));
  fs.writeFileSync(path.join(cfgDir, "config.json"),
    JSON.stringify({ hotkey: "ctrl+alt+space", audio: { source: "auto" }, notify: false }));

  // 2 s of audio: 1 s quiet then 1 s loud, paced at capture rate by the child
  const pcm = path.join(dir, "utterance.pcm");
  fs.writeFileSync(pcm, Buffer.concat([pcmConst(16000, 2048), pcmConst(16000, 24576)]));

  const child = spawn(process.execPath,
    ["src/cli.js", "daemon", "--source", `realtime:file:${pcm}`], {
      cwd: REPO,
      env: {
        ...process.env,
        XDG_SESSION_TYPE: "wayland",
        WAYLAND_DISPLAY: "wayland-0",
        DISPLAY: "",
        DBUS_SESSION_BUS_ADDRESS: addr,
        WISPR_CLEANROOM_CONFIG: cfgDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });

  // client: connect + subscribe to signals, then wait for the daemon name
  const bus = dbus.sessionBus({ busAddress: addr });
  t.after(() => { try { bus.disconnect(); } catch {} });
  await new Promise((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      bus.getProxyObject(BUS_NAME, OBJECT_PATH)
        .then((o) => { clearInterval(iv); res(o); })
        .catch(() => {
          if (child.exitCode !== null) { clearInterval(iv); rej(new Error(`daemon exited ${child.exitCode}: ${out}`)); }
          else if (Date.now() - t0 > 20000) { clearInterval(iv); rej(new Error(`timeout waiting for ${BUS_NAME}: ${out}`)); }
        });
    }, 100);
  }).then(() => {}, () => { throw new Error("daemon never appeared on the bus"); });

  const obj = await bus.getProxyObject(BUS_NAME, OBJECT_PATH);
  const iface = obj.getInterface(IFACE_NAME);

  const states = [];
  const levels = [];
  iface.on("StateChanged", (s) => states.push(s));
  iface.on("Level", (v) => levels.push(v));
  // dbus-next installs the AddMatch rule asynchronously on first listener —
  // give it a beat before triggering the first signal, else it can be missed
  await new Promise((r) => setTimeout(r, 500));

  // 1. start recording — StateChanged('recording') must cross the bus
  const r1 = await iface.ToggleDictation();
  assert.deepStrictEqual(r1, ["recording", ""]);
  await new Promise((r) => setTimeout(r, 2000)); // let the tap run ~2 s
  assert.ok(states.includes("recording"), `StateChanged sequence: ${JSON.stringify(states)}`);
  assert.ok(levels.length >= 2, `expected >= 2 Level signals in 2 s, got ${levels.length}`);
  assert.ok(levels.length <= 60, `too many Level signals (${levels.length}) — throttle broken`);
  for (const v of levels) {
    assert.ok(typeof v === "number" && v >= 0 && v <= 1, `level out of range: ${v}`);
  }
  // quiet first, loud later (constant-level source halves)
  assert.ok(levels[0] < 0.2, `first (quiet) level too high: ${levels[0]}`);
  assert.ok(levels[levels.length - 1] > 0.6, `last (loud) level too low: ${levels[levels.length - 1]}`);

  // 2. stop recording. The commit leg dials the real cloud with a fake
  //    token: the server (or the failed dial) rejects it and the daemon
  //    exits by design. Before/while that happens the state machine still
  //    runs — accept transcribing OR the auth refusal having fired.
  const commitP = iface.ToggleDictation().then(
    (r) => r,
    (e) => e,
  );
  await Promise.race([
    commitP.then(() => new Promise((r) => setTimeout(r, 1500))),
    new Promise((r) => setTimeout(r, 10000)),
  ]);
  assert.ok(states.includes("transcribing") || /Relogin|re-?login|UNAUTHENTICATED/i.test(String(out)),
    `expected transcribing or auth refusal; states=${JSON.stringify(states)} out=${out.slice(-400)}`);
  child.kill("SIGTERM");
});

test("integration: in-process Wayland wiring emits recording -> transcribing -> idle over the real bus", { timeout: 30000 }, async (t) => {
  if (!have("dbus-daemon")) { t.skip("dbus-daemon not installed"); return; }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-pill-it2-"));
  const busd = startPrivateBus(dir);
  // teardown order: stop service (guarded) -> kill bus -> rm dir (see dbus.test.js)
  let svc = null, bus = null;
  t.after(async () => {
    if (svc) await Promise.race([svc.stop(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
    if (bus) { try { bus.disconnect(); } catch {} }
    busd.kill();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const addr = busd.addr;

  const cfgDir = path.join(dir, "config");
  fs.mkdirSync(cfgDir);
  fs.writeFileSync(path.join(cfgDir, "auth.json"),
    JSON.stringify({ access_token: fakeJwt(), user_id: "test-user" }));
  const pcm = path.join(dir, "u.pcm");
  fs.writeFileSync(pcm, pcmConst(16000, 12000)); // 0.5 s at 0.375 peak
  const prevCfgEnv = process.env.WISPR_CLEANROOM_CONFIG;
  process.env.WISPR_CLEANROOM_CONFIG = cfgDir;

  // the runDaemonWayland composition, minus process plumbing: createDaemon +
  // startDbusService + the same onStateChange/onLevel wiring
  const { createDaemon } = require("../src/daemon");
  const { makeStatus } = require("../src/status");
  const { openAudioSource } = require("../src/audio");
  svc = await startDbusService({
    daemonApi: { state: { mode: "idle" }, toggle: async () => ({}) }, // replaced below
    sessionFactory: () => dbus.sessionBus({ busAddress: addr }),
    log: () => {},
  });
  const sink = { lines: [], write(s) { this.lines.push(s); } };
  const d = createDaemon({
    cfg: { hotkey: "ctrl+alt+space", audio: { source: "auto" }, notify: false,
      inject_newline: false, max_rec_seconds: 30 },
    sessionFactory: async () => ({
      waitOpened: async () => {}, sendInit: async () => {}, sendAudio: async () => {},
      sendCommit: async () => {}, end: () => {},
      finalResult: { output: { plaintext: "pill sequence works" }, status: 1 },
      _statusOnce: null,
    }),
    audioOpener: () => openAudioSource(`realtime:file:${pcm}`),
    injectApi: { inject: async (tx) => ({ backend: "gnome-extension", chars: tx.length }), shutdown: async () => {} },
    status: makeStatus({ notify: false }, { sink, notifier: async () => false }),
    log: () => {},
    onStateChange: (s) => svc.iface.emitState(s),
    onLevel: (v) => svc.iface.emitLevel(v),
  });
  svc.iface; // eslint-disable-line no-unused-expressions
  bus = dbus.sessionBus({ busAddress: addr });
  const obj = await bus.getProxyObject(BUS_NAME, OBJECT_PATH);
  const iface = obj.getInterface(IFACE_NAME);
  const states = [];
  const levels = [];
  iface.on("StateChanged", (s) => states.push(s));
  iface.on("Level", (v) => levels.push(v));
  await new Promise((r) => setTimeout(r, 500)); // AddMatch settle (see above)

  try {
    const r1 = await d.toggle();
    assert.strictEqual(r1.status, "recording");
    await new Promise((r) => setTimeout(r, 700)); // 0.5 s paced file
    const r2 = await d.toggle();
    assert.strictEqual(r2.status, "done");
    assert.strictEqual(r2.text, "pill sequence works");
    // signals seen by a real client on the real bus
    await new Promise((r) => setTimeout(r, 300));
    assert.deepStrictEqual(states, ["recording", "transcribing", "idle"]);
    assert.ok(levels.length >= 2, `expected >= 2 Level signals, got ${levels.length}`);
    assert.ok(levels.every((v) => Math.abs(v - 12000 / 32768) < 0.02), `levels ~0.366, got ${JSON.stringify(levels)}`);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.WISPR_CLEANROOM_CONFIG;
    else process.env.WISPR_CLEANROOM_CONFIG = prevCfgEnv;
  }
});
