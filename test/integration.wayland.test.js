"use strict";
/**
 * Integration test: REAL daemon process (runDaemon via cli.js) in Wayland
 * mode on a private session bus — no GNOME, no network assertions.
 *
 * Proves the M3 routing end-to-end in a child process:
 *   XDG_SESSION_TYPE=wayland  ->  runDaemonWayland (NOT the X11 path)
 *   -> owns dev.bravix.WisprCleanroom on the bus
 *   -> gdbus introspect shows the full interface
 *   -> ToggleDictation() -> ('recording','')  (audio started from file:)
 *
 * The second toggle (commit -> cloud) is deliberately NOT exercised here:
 * it would need a live token; the toggle state machine itself is covered by
 * test/toggle.test.js and the D-Bus mapping by test/dbus.test.js.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO = path.join(__dirname, "..");

function have(bin) {
  return spawnSync("which", [bin], { encoding: "utf8" }).status === 0;
}

/** fabricated JWT with a far-future exp so runDaemon's token check passes */
function fakeJwt() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "test-user", exp: 4102444800 })}.sig`;
}

function waitFile(p, ms) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (fs.existsSync(p)) { clearInterval(iv); resolve(); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout: ${p}`)); }
    }, 50);
  });
}

function waitGdbus(addr, args, ms) {
  return new Promise((resolve) => {
    const run = (attempt) => {
      const p = spawn("gdbus", args, { env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: addr } });
      let out = "", err = "";
      p.stdout.on("data", (d) => { out += d; });
      p.stderr.on("data", (d) => { err += d; });
      p.on("error", () => resolve(null));
      p.on("close", (code) => {
        if (code === 0) resolve(out);
        else if (Date.now() - start > ms) resolve(null);
        else setTimeout(() => run(attempt + 1), 250);
      });
    };
    const start = Date.now();
    run(0);
  });
}

/** Start a private session bus; returns { addr, kill } (kill in t.after!). */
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

test("integration: runDaemon routes to Wayland/D-Bus mode on a private bus", { timeout: 45000 }, async (t) => {
  if (!have("dbus-daemon") || !have("gdbus")) { t.skip("dbus-daemon/gdbus not installed"); return; }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-wayland-it-"));
  const busd = startBusDaemon(path.join(dir, "bus"));
  t.after(() => { busd.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const addr = busd.addr;

  // isolated config dir with an unexpired fake token
  const cfgDir = path.join(dir, "config");
  fs.mkdirSync(cfgDir);
  fs.writeFileSync(path.join(cfgDir, "auth.json"),
    JSON.stringify({ access_token: fakeJwt(), user_id: "test-user" }));
  fs.writeFileSync(path.join(cfgDir, "config.json"),
    JSON.stringify({ hotkey: "ctrl+alt+space", audio: { source: "auto" }, notify: false }));

  const pcm = path.join(dir, "utterance.pcm");
  fs.writeFileSync(pcm, Buffer.alloc(16000 * 2)); // 1s silence

  const child = spawn(process.execPath, ["src/cli.js", "daemon", "--source", `file:${pcm}`], {
    cwd: REPO,
    env: {
      ...process.env,
      XDG_SESSION_TYPE: "wayland",       // <- routes runDaemon into Wayland mode
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: "",                        // no X server
      DBUS_SESSION_BUS_ADDRESS: addr,
      WISPR_CLEANROOM_CONFIG: cfgDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });

  // 1. the daemon must announce Wayland/D-Bus mode (not the X11 refusal)
  const modeLine = await new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (/Wayland\/D-Bus mode/.test(out)) { clearInterval(iv); resolve(true); }
      else if (/requires an X11 session|not inside a graphical session/.test(out)) {
        clearInterval(iv); resolve(new Error(`daemon took the X11/headless refusal path: ${out}`));
      } else if (child.exitCode !== null) {
        clearInterval(iv); resolve(new Error(`daemon exited ${child.exitCode}: ${out}`));
      } else if (Date.now() - t0 > 20000) { clearInterval(iv); resolve(new Error(`timeout: ${out}`)); }
    }, 100);
  });
  assert.ok(modeLine === true, String(modeLine));

  // 2. name is on the bus and introspection shows the surface
  const intro = await waitGdbus(addr, ["introspect", "--session", "--dest", "dev.bravix.WisprCleanroom",
    "--object-path", "/dev/bravix/WisprCleanroom"], 15000);
  assert.ok(intro && intro.includes("ToggleDictation"), `introspect: ${intro}`);

  // 3. ToggleDictation starts recording (file audio source — offline)
  const call = await waitGdbus(addr, ["call", "--session", "--dest", "dev.bravix.WisprCleanroom",
    "--object-path", "/dev/bravix/WisprCleanroom",
    "--method", "dev.bravix.WisprCleanroom.ToggleDictation"], 15000);
  assert.ok(call && /'recording', ''/.test(call), `ToggleDictation: ${call}`);

  // 4. Status property reflects recording
  const prop = await waitGdbus(addr, ["call", "--session", "--dest", "dev.bravix.WisprCleanroom",
    "--object-path", "/dev/bravix/WisprCleanroom",
    "--method", "org.freedesktop.DBus.Properties.Get",
    "dev.bravix.WisprCleanroom", "Status"], 15000);
  assert.ok(prop && /'recording'/.test(prop), `Status: ${prop}`);

  // 5. graceful stop
  child.kill("SIGTERM");
  const code = await new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (child.exitCode !== null) { clearInterval(iv); resolve(child.exitCode); }
      else if (Date.now() - t0 > 10000) { clearInterval(iv); child.kill("SIGKILL"); resolve("hung"); }
    }, 100);
  });
  assert.strictEqual(code, 0, `SIGTERM should exit 0 (got ${code}); output: ${out}`);
});
