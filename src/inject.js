"use strict";
/**
 * Text injection backend selector — unit-testable without any display.
 *
 * selectBackend(env, probes) -> { backend, why, command }
 *   X11:     XDG_SESSION_TYPE unset/x11/xcb (+DISPLAY set)  -> x11helper/XTEST
 *   Wayland: XDG_SESSION_TYPE=wayland -> ydotool, then wtype
 *
 * inject(text, opts): resolves {backend, chars} once a backend is alive.
 * On Wayland with neither tool present it fails loudly with install hints.
 */
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const X11_HELPER = path.join(__dirname, "x11helper.js");

/**
 * True when running inside a Wayland session (XDG_SESSION_TYPE=wayland, or
 * WAYLAND_DISPLAY without any DISPLAY). XDG_SESSION_TYPE wins over DISPLAY
 * (an XWayland DISPLAY is present in GNOME-Wayland sessions too).
 * Exported for the daemon: the Wayland/D-Bus mode keys off this and does
 * NOT type via x11/ydotool (injection belongs to the GNOME extension).
 */
function isWaylandSession(env = process.env) {
  const st = (env.XDG_SESSION_TYPE || "").toLowerCase();
  return st === "wayland" || (!st && !!env.WAYLAND_DISPLAY && !env.DISPLAY);
}

function which(bin) {
  const r = spawnSync("which", [bin], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Pure function: pick the backend from env + probe results.
 * env: { DISPLAY, XDG_SESSION_TYPE, WAYLAND_DISPLAY }
 * probes: { ydotool, wtype } booleans (which-style), injected for tests.
 */
function selectBackend(env = process.env, probes = {}) {
  const st = (env.XDG_SESSION_TYPE || "").toLowerCase();
  const isWayland = isWaylandSession(env);
  if (!isWayland) {
    if (env.DISPLAY) return { backend: "x11", command: null, why: `X11 session (DISPLAY=${env.DISPLAY})` };
    return {
      backend: null,
      why: "no DISPLAY and XDG_SESSION_TYPE is not wayland — not inside a graphical session",
      hint: "Run from a desktop session, or set DISPLAY (X11) / XDG_SESSION_TYPE=wayland.",
    };
  }
  if (probes.ydotool) {
    return { backend: "ydotool", command: probes.ydotoolPath, why: "Wayland session; ydotool found" };
  }
  if (probes.wtype) {
    return { backend: "wtype", command: probes.wtypePath, why: "Wayland session; wtype found" };
  }
  return {
    backend: null,
    why: "Wayland session but no Wayland typing tool found",
    hint: "GNOME-Wayland: install the bundled GNOME Shell extension (extension/ install.sh) — " +
      "it owns the hotkey and injects via clipboard+Ctrl+V; no typing tool needed.\n" +
      "Other Wayland: install one of:\n" +
      "  ydotool (works everywhere; needs the ydotoold daemon enabled):\n" +
      "    sudo apt install ydotool   # then: sudo systemctl enable --now ydotool\n" +
      "  wtype (simpler, wlroots compositors only — NOT GNOME-Wayland):\n" +
      "    sudo apt install wtype",
  };
}

/** Probe the system once; returns probe map for selectBackend. */
function probeSystem() {
  const ydotoolPath = which("ydotool");
  const wtypePath = which("wtype");
  return {
    ydotool: !!ydotoolPath, wtype: !!wtypePath, ydotoolPath, wtypePath,
    // ydotoold listening? (ydotool without the daemon fails at use time)
    ydotoold: checkYdotoold(),
  };
}

/** Detect a running ydotoold: uinput socket at /run/.ydotool_socket (0.1.x)
 *  or YDOTOOLD_SOCKET env override. Conservative: only claims running when
 *  the socket exists; missing socket => hint, not an error. */
function checkYdotoold() {
  const sock = process.env.YDOTOOLD_SOCKET || "/run/.ydotool_socket";
  try { return fs.existsSync(sock); } catch { return false; }
}

// ---------- backends ----------

let x11Proc = null; // singleton X11 helper process
let x11Queue = null;
let hotkeyHandler = null; // set by daemon: ({ev:'hotkey',state}) => void

function x11Start() {
  if (x11Proc && x11Proc.exitCode === null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let buf = "";
    let ready = false;
    const p = spawn(process.execPath, [X11_HELPER], { stdio: ["pipe", "pipe", "inherit"] });
    x11Proc = p;
    x11Queue = [];
    const onLine = (obj) => {
      if (obj.ev === "ready") { ready = true; resolve(); }
      else if (obj.ev === "fatal") {
        const e = new Error(obj.msg); e.code = "X11_FATAL";
        if (!ready) reject(e); else { x11Fail(e); }
      }
      else if (obj.ev === "error") {
        if (obj.cmd === "type" || obj.cmd === "grab") x11Dispatch(obj);
        else x11Fail(new Error(obj.msg || "x11helper error"));
      }
      else if (obj.ev === "typed" || obj.ev === "grabbed" || obj.ev === "ungrabbed" || obj.ev === "pong") {
        x11Dispatch(obj);
      }
      else if (obj.ev === "hotkey" && hotkeyHandler) hotkeyHandler(obj);
    };
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try { onLine(JSON.parse(line)); } catch {}
      }
    });
    p.on("exit", (code) => {
      const e = new Error(`x11helper exited (code ${code})`);
      x11Fail(e);
      if (!ready) reject(e);
    });
    p.on("error", (e) => { if (!ready) reject(e); else x11Fail(e); });
  });
}

function x11Fail(err) {
  // reject all pending type requests
  const q = x11Queue; x11Queue = [];
  for (const { reject } of q) reject(err);
}

function x11Send(obj) {
  return new Promise((resolve, reject) => {
    if (!x11Proc || x11Proc.exitCode !== null) return reject(new Error("x11helper not running"));
    x11Queue.push({ resolve, reject });
    x11Proc.stdin.write(JSON.stringify(obj) + "\n", (err) => err && reject(err));
  });
}

// resolve ack'd requests from the helper (FIFO: x11helper replies in order)
function x11Dispatch(obj) {
  if (x11Queue.length) {
    const { resolve, reject } = x11Queue.shift();
    if (obj.ev === "error") reject(new Error(obj.msg));
    else resolve(obj);
  }
}

function x11Type(text, { newline = false } = {}) {
  return x11Send({ cmd: "type", text, newline }).then((o) => o.chars);
}

// (helper events are routed in x11Start: acks -> x11Dispatch, hotkey -> hotkeyHandler)

function waylandType(bin, text, { newline = false } = {}) {
  const run = (args) => new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let errOut = "";
    p.stderr.on("data", (d) => { errOut += d; });
    p.on("error", (e) => reject(new Error(`${bin} failed to start: ${e.message}`)));
    p.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${bin} exited ${code}: ${errOut.trim().slice(0, 300)}`));
    });
  });
  // NOTE: `--` ends option parsing for BOTH tools, so Return must be a
  // separate invocation AFTER the text (order matters).
  return (async () => {
    if (bin === "ydotool") {
      await run(["type", "--", text + (newline ? "\n" : "")]);
    } else {
      await run(["--", text]);
      if (newline) await run(["-k", "Return"]);
    }
    return text.length + (newline ? 1 : 0);
  })();
}

/**
 * Inject text at the cursor. Auto-selects backend on first use (cached).
 * opts.force: "x11" | "ydotool | wtype" for tests / config override.
 * Resolves { backend, chars }.
 */
async function inject(text, opts = {}) {
  if (typeof text !== "string" || text.length === 0) return { backend: null, chars: 0 };
  const sel = opts.selection ||
    selectBackend(process.env, opts.force ? probeForForce(opts.force) : probeSystem());
  if (!sel.backend) {
    const e = new Error(`${sel.why}\n${sel.hint || ""}`.trim());
    e.code = "NO_INJECT_BACKEND";
    throw e;
  }
  if (sel.backend === "x11") {
    await x11Start();
    const chars = await x11Type(text, { newline: !!opts.newline });
    return { backend: "x11", chars };
  }
  const chars = await waylandType(sel.backend, text, { newline: !!opts.newline });
  return { backend: sel.backend, chars };
}

function probeForForce(force) {
  if (force === "x11") return {}; // DISPLAY check is env-only
  const p = probeSystem();
  return force === "ydotool" ? { ydotool: true, ydotoolPath: p.ydotoolPath || "ydotool" }
    : force === "wtype" ? { wtype: true, wtypePath: p.wtypePath || "wtype" } : {};
}

/** daemon hook: grab hotkey via the shared x11helper process (X11 only). */
async function grabHotkey(accel) {
  await x11Start();
  return x11Send({ cmd: "grab", accel });
}

/** daemon hook: receive hotkey press/release events (X11 backend). */
function onHotkey(fn) { hotkeyHandler = fn; }

async function ungrabHotkey() {
  if (x11Proc && x11Proc.exitCode === null) return x11Send({ cmd: "ungrab" });
  return null;
}

async function shutdown() {
  if (x11Proc && x11Proc.exitCode === null) {
    try { await x11Send({ cmd: "ungrab" }); } catch {}
    x11Proc.stdin.end();
    await new Promise((r) => {
      const t = setTimeout(r, 1500);
      x11Proc.once("exit", () => { clearTimeout(t); r(); });
    });
  }
  x11Proc = null;
}

module.exports = {
  selectBackend, probeSystem, inject, which, isWaylandSession,
  grabHotkey, ungrabHotkey, onHotkey, shutdown,
  _test: { x11Start, x11Send, x11Type, waylandType, x11Dispatch, checkYdotoold, reset: () => { x11Proc = null; x11Queue = []; } },
};
