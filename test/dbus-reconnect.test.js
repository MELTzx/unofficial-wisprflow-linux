"use strict";
/**
 * M6 bus-restart reconnect test (real private buses; skips without
 * dbus-daemon). Scenario: service owns the name -> bus daemon killed ->
 * fresh bus daemon on the SAME address -> service must reconnect, re-own
 * dev.bravix.WisprCleanroom, and answer calls again.
 *
 * Teardown follows the ordering lesson from dbus.test.js: disconnect clients,
 * race-capped service stop, then kill daemons (both generations).
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dbus = require("dbus-next");
const { startDbusService, BUS_NAME, OBJECT_PATH, IFACE_NAME } = require("../src/dbus");

function fakeDaemon() {
  const d = { state: { mode: "idle" }, toggle: async () => ({ status: "recording" }) };
  return d;
}

function haveDbusDaemon() {
  return spawnSync("which", ["dbus-daemon"], { encoding: "utf8" }).status === 0;
}

/** start a private bus daemon on sock; returns { addr, pid, kill } */
function startBusDaemon(sock) {
  const r = spawnSync("dbus-daemon",
    ["--session", "--print-address=1", "--print-pid=2", "--fork", `--address=unix:path=${sock}`],
    { encoding: "utf8", timeout: 10000 });
  if (!fs.existsSync(sock)) throw new Error(`private dbus-daemon failed to start: ${r.stderr}`);
  const pid = parseInt(r.stderr.trim().split("\n").pop(), 10);
  return {
    addr: `unix:path=${sock}`,
    pid,
    kill: () => { if (Number.isFinite(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} } },
  };
}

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

/** wait until pred() is true; throws after timeoutMs */
async function waitFor(pred, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    if (pred()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("integration: service reconnects and re-owns the name after a bus restart", { timeout: 60000 }, async (t) => {
  if (!haveDbusDaemon()) { t.skip("dbus-daemon not installed"); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-dbus-reconnect-"));
  const sock = path.join(dir, "bus");
  let busd = startBusDaemon(sock);
  const killedPids = [busd.pid];
  let svc = null;
  const events = [];
  t.after(async () => {
    if (svc) await Promise.race([svc.stop(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
    busd.kill();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const addr = busd.addr;
  const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: addr };

  svc = await startDbusService({
    daemonApi: fakeDaemon(),
    sessionFactory: () => dbus.sessionBus({ busAddress: addr }),
    log: (m) => events.push(m),
    reconnectDelayMs: 500,   // fast retries for the test
    reconnectMaxMs: 4000,
    healthIntervalMs: 1000,  // fast detection for the test (prod default 60s)
    onReconnect: (n) => events.push(`reconnect#${n}`),
  });
  assert.strictEqual(svc.reconnects, 0);

  // sanity: answering before the chaos
  const pre = await gdbusAsync(["call", "--session", "--dest", BUS_NAME,
    "--object-path", OBJECT_PATH, "--method", `${IFACE_NAME}.ToggleDictation`], env, 10000);
  assert.strictEqual(pre.status, 0, `pre-kill call failed: ${pre.stderr}`);

  // --- kill the bus daemon ---
  busd.kill();
  await waitFor(() => { try { process.kill(busd.pid, 0); return false; } catch { return true; } }, 5000, "bus daemon death");

  // service should notice (error or health poll) and start retrying
  await waitFor(() => svc.reconnects === 0 && events.some((m) => m.includes("connection lost")), 8000, "disconnect notice");

  // --- fresh bus daemon on the SAME address (the bus-restart scenario) ---
  busd = startBusDaemon(sock);
  killedPids.push(busd.pid);

  // service must re-own and answer again
  await waitFor(() => svc.reconnects >= 1, 20000, "reconnect");
  const post = await gdbusAsync(["call", "--session", "--dest", BUS_NAME,
    "--object-path", OBJECT_PATH, "--method", `${IFACE_NAME}.ToggleDictation`], env, 10000);
  assert.strictEqual(post.status, 0, `post-restart call failed: ${post.stderr}`);
  assert.match(post.stdout, /\('recording', ''\)/);
  assert.ok(events.some((m) => m.includes("re-owned")), events.join(" | "));
});
