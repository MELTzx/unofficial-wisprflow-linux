#!/usr/bin/env node
"use strict";
/**
 * x11helper — one X11 connection (pure-JS `x11` protocol client) providing
 * BOTH hotkey grabbing (XGrabKey on root) and XTEST text injection.
 *
 * Runs as a child process of the daemon; JSON-lines over stdio.
 *
 * Protocol (one JSON object per line, both directions):
 *   -> {"cmd":"ping"}                          -> {"ev":"pong"} | {"ev":"error"...}
 *   -> {"cmd":"grab","accel":"ctrl+alt+space"} -> {"ev":"grabbed",...} | {"ev":"error"...}
 *   -> {"cmd":"ungrab"}                        -> {"ev":"ungrabbed"}
 *   -> {"cmd":"type","text":"hi","newline":bool} -> {"ev":"typed","chars":N}
 *   -> {"cmd":"focus-report","on":bool}        -> {"ev":"focus", "name": "..."} on changes
 *   <- {"ev":"hotkey","state":"press"|"release","serial":N}
 *   <- {"ev":"ready"} on startup
 *
 * Exit codes: 0 clean; 3 no DISPLAY/cannot connect; 4 XTEST missing;
 * 5 grab failed (taken by another app / unknown key).
 */
const x11 = require("x11");
const keysyms = require("x11/lib/keysyms");

const AnyModifier = 1 << 15;
const GrabModeAsync = 1;

// modifier masks (X protocol)
const SHIFT = 1, CAPSLOCK = 2, CTRL = 4, ALT = 8, NUMLOCK = 16, SUPER = 64;

let X = null, display = null, root = 0;
let grabbedKeycode = 0;
let hotkeySerial = 0;
let focusReport = false;
let lastFocusName = "";
let kbMap = null; // keycode -> [keysyms]

function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

// canonical daemon key name -> X11 keysym name
const KEY_TO_X11 = {
  space: "space", enter: "Return", return: "Return", tab: "Tab",
  escape: "Escape", backspace: "BackSpace", delete: "Delete", insert: "Insert",
  home: "Home", end: "End", page_up: "Prior", page_down: "Next",
  up: "Up", down: "Down", left: "Left", right: "Right",
  comma: "comma", period: "period", semicolon: "semicolon", slash: "slash",
  backslash: "backslash", apostrophe: "apostrophe", grave: "grave",
  minus: "minus", equal: "equal", bracket_left: "bracketleft",
  bracket_right: "bracketright", caps_lock: "Caps_Lock", num_lock: "Num_Lock",
};
for (let i = 1; i <= 12; i++) KEY_TO_X11[`f${i}`] = `F${i}`;

function keysymByName(name) {
  // keysyms.js maps X name "XK_<name>" -> { code, description }
  const e = keysyms[`XK_${name}`] ?? keysyms[name.replace(/^XK_/i, "")];
  return e ? e.code : 0;
}

function loadKeyboardMap(cb) {
  const n = display.max_keycode - display.min_keycode + 1;
  X.GetKeyboardMapping(display.min_keycode, n, (err, rows) => {
    if (err) return cb(err);
    kbMap = rows;
    cb(null);
  });
}

/** keycode + shift-level for a keysym, using the live keyboard mapping. */
function keysymToKey(keysym) {
  if (!kbMap) return null;
  for (let i = 0; i < kbMap.length; i++) {
    const row = kbMap[i] || [];
    // levels 0/1 only (base + shift); group2 (levels 2/3) is layout-dependent
    for (let level = 0; level < Math.min(2, row.length); level++) {
      if (row[level] === keysym) return { keycode: display.min_keycode + i, level };
    }
  }
  return null;
}

function accelParse(accel) {
  // "ctrl+alt+space" -> { mods: {ctrl,alt,...}, keyName }
  const parts = accel.split("+");
  const keyName = parts.pop();
  const mods = { ctrl: false, shift: false, alt: false, super: false };
  for (const m of parts) {
    if (!(m in mods)) throw new Error(`unknown modifier ${JSON.stringify(m)}`);
    mods[m] = true;
  }
  return { mods, keyName };
}

function modsToMask(mods) {
  let m = 0;
  if (mods.shift) m |= SHIFT;
  if (mods.ctrl) m |= CTRL;
  if (mods.alt) m |= ALT;
  if (mods.super) m |= SUPER;
  return m;
}

function doGrab(accel) {
  const { mods, keyName } = accelParse(accel);
  const symName = KEY_TO_X11[keyName] ?? keyName;
  const keysym = keysymByName(symName);
  if (!keysym) return send({ ev: "error", cmd: "grab", msg: `unknown key ${JSON.stringify(keyName)}` });
  const key = keysymToKey(keysym);
  if (!key) return send({ ev: "error", cmd: "grab", msg: `no keycode for ${keyName} on this keyboard map` });
  if (grabbedKeycode) doUngrab();
  // Grab with the exact modifier mask, plus variants covering lock modifiers
  // (NumLock/CapsLock) — classic xbindjs trick. AnyModifier would also match
  // stray chords (e.g. ctrl+alt+shift+space) so exact masks are better.
  const base = modsToMask(mods);
  const masks = new Set([base, base | NUMLOCK, base | CAPSLOCK, base | NUMLOCK | CAPSLOCK]);
  let failures = 0;
  let pending = masks.size;
  for (const m of masks) {
    X.GrabKey(root, false, m, key.keycode, GrabModeAsync, GrabModeAsync, (err) => {
      pending--;
      if (err && err.error !== 10 /* AccessExpired/already-grabbed is not a thing; 10=AccessControlViolation */) {
        // error 8 = BadMatch... treat any error as failure of that variant
        failures++;
      }
      if (pending === 0) {
        if (failures === masks.size) {
          grabbedKeycode = 0;
          send({ ev: "error", cmd: "grab", msg: `XGrabKey failed for ${accel} — hotkey likely taken by the desktop environment` });
        } else {
          grabbedKeycode = key.keycode;
          send({ ev: "grabbed", accel, keycode: key.keycode });
        }
      }
    });
  }
}

function doUngrab() {
  if (!grabbedKeycode || !X) return;
  // ungrab all modifier variants of this keycode
  for (let m = 0; m <= 0xff; m++) {
    // only the ones we plausibly grabbed: 0..0x9f is overkill; do targeted set
  }
  const masks = [0, NUMLOCK, CAPSLOCK, NUMLOCK | CAPSLOCK, SHIFT, CTRL, ALT, SUPER,
    CTRL | ALT, CTRL | SHIFT, CTRL | SUPER, ALT | SHIFT, ALT | SUPER, SHIFT | SUPER,
    CTRL | ALT | SHIFT, CTRL | ALT | SUPER, CTRL | SHIFT | SUPER, ALT | SHIFT | SUPER,
    CTRL | ALT | SHIFT | SUPER];
  for (const m of masks) X.UngrabKey(grabbedKeycode, m, root);
  grabbedKeycode = 0;
}

// ---------- typing via XTEST ----------

function tapKey(keycode, press) {
  X.xtest.FakeInput(press ? 2 : 3, keycode, 0, 0, 0, 0);
}

/** Type one char given its keysym and required shift level. */
function typeKeysym(keysym) {
  const key = keysymToKey(keysym);
  if (!key) return false;
  const shiftKc = keysymToKey(keysymByName("Shift_L"));
  if (key.level === 1 && shiftKc) {
    tapKey(shiftKc.keycode, true);
    tapKey(key.keycode, true);
    tapKey(key.keycode, false);
    tapKey(shiftKc.keycode, false);
  } else {
    tapKey(key.keycode, true);
    tapKey(key.keycode, false);
  }
  return true;
}

/**
 * Type text at the cursor. ASCII via latin-1 keysyms; other Unicode via the
 * 0x01000000+cp keysym convention if the keyboard map has it; else skipped
 * with an error event (transcripts are overwhelmingly ASCII).
 */
function typeText(text, { newline = false } = {}) {
  let count = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === 10) { if (typeKeysym(0xff0d)) count++; continue; }     // \n -> Return
    if (code === 9) { if (typeKeysym(0xff09)) count++; continue; }     // \t -> Tab
    if (code === 13) continue;                                          // drop \r
    if (code >= 0x20 && code <= 0x7e) { if (typeKeysym(code)) count++; continue; }
    // latin-1 supplement / Unicode: try direct keysym
    const sym = code <= 0xff ? code : 0x01000000 + code;
    if (typeKeysym(sym)) count++;
    else send({ ev: "error", cmd: "type", msg: `cannot type U+${code.toString(16).padStart(4, "0")} on this keyboard layout — skipped` });
  }
  if (newline && typeKeysym(0xff0d)) count++;
  X.flush();
  return count;
}

// ---------- events ----------

function onEvent(ev) {
  if (ev.name === "KeyPress" || ev.name === "KeyRelease") {
    if (grabbedKeycode && ev.keycode === grabbedKeycode) {
      hotkeySerial++;
      send({
        ev: "hotkey",
        state: ev.name === "KeyPress" ? "press" : "release",
        serial: hotkeySerial,
      });
    }
    return;
  }
  if (ev.name === "FocusIn" || ev.name === "FocusOut" || ev.name === "PropertyNotify") {
    if (focusReport) reportFocus();
  }
}

function reportFocus() {
  X.GetInputFocus((err, focus) => {
    if (err) return;
    let name = `0x${(focus.focus >>> 0).toString(16)}`;
    if (err || !focus.focus || focus.focus === 1) {
      if (name !== lastFocusName) { lastFocusName = name; send({ ev: "focus", name }); }
      return;
    }
    // WM_NAME may be unset or the window may vanish mid-request — errors here
    // are non-fatal; fall back to the window id.
    X.GetProperty(0, focus.focus, X.atoms.WM_NAME, 0, 0, 64, (err2, prop) => {
      if (!err2 && prop && prop.data && prop.data.length) {
        const s = prop.data.toString("latin1").replace(/\0.*$/, "").slice(0, 60);
        if (s) name = s;
      }
      if (name !== lastFocusName) {
        lastFocusName = name;
        send({ ev: "focus", name });
      }
    });
  });
}

// ---------- startup + stdin loop ----------

function main() {
  if (!process.env.DISPLAY) {
    send({ ev: "fatal", msg: "DISPLAY is not set — X11 backend requires an X session" });
    process.exit(3);
  }
  x11.createClient((err, d) => {
    if (err) {
      send({ ev: "fatal", msg: `cannot connect to display ${process.env.DISPLAY}: ${err.message}` });
      process.exit(3);
    }
    display = d;
    X = d.client;
    root = d.screen[0].root;
    X.on("error", (e) => send({ ev: "error", msg: `X protocol error: ${e.message}` }));
    X.require("xtest", (err2, ext) => {
      if (err2) {
        send({ ev: "fatal", msg: `XTEST extension unavailable: ${err2.message}` });
        process.exit(4);
      }
      X.xtest = ext;
      loadKeyboardMap((err3) => {
        if (err3) {
          send({ ev: "fatal", msg: `GetKeyboardMapping failed: ${err3.message}` });
          process.exit(4);
        }
        X.ChangeWindowAttributes(root, { eventMask: x11.eventMask.KeyPress | x11.eventMask.KeyRelease | x11.eventMask.FocusChange | x11.eventMask.PropertyChange }, (err4) => {
          if (err4) send({ ev: "error", msg: `root event mask: ${err4.message}` });
        });
        X.on("event", onEvent);
        send({ ev: "ready", display: process.env.DISPLAY });
        // now dispatch anything that arrived during the handshake
        const q = queuedCmds; queuedCmds = [];
        for (const m of q) { try { handleCommand(m); } catch (e) { send({ ev: "error", msg: e.message }); } }
      });
    });
  }).on("error", (e) => {
    send({ ev: "fatal", msg: `x11 client error: ${e.message}` });
    process.exit(3);
  });
}

let buf = "";
let queuedCmds = [];
function handleCommand(msg) {
  switch (msg.cmd) {
    case "ping":
      send({ ev: "pong" });
      break;
    case "grab":
      if (!X) return send({ ev: "error", cmd: "grab", msg: "not ready" });
      doGrab(String(msg.accel || "").toLowerCase());
      break;
    case "ungrab":
      if (!X) return send({ ev: "error", cmd: "ungrab", msg: "not ready" });
      doUngrab();
      send({ ev: "ungrabbed" });
      break;
    case "type":
      if (!X) return send({ ev: "error", cmd: "type", msg: "not ready" });
      send({ ev: "typed", chars: typeText(String(msg.text ?? ""), { newline: !!msg.newline }) });
      break;
    case "focus-report":
      if (!X) return send({ ev: "error", cmd: "focus-report", msg: "not ready" });
      focusReport = !!msg.on;
      if (focusReport) reportFocus();
      break;
    default:
      send({ ev: "error", msg: `unknown cmd ${JSON.stringify(msg.cmd)}` });
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); }
    catch { send({ ev: "error", msg: "bad json on stdin" }); continue; }
    if (!X) { queuedCmds.push(msg); continue; } // X handshake still in flight
    try { handleCommand(msg); }
    catch (e) { send({ ev: "error", msg: e.message }); }
  }
});
process.stdin.on("end", () => { doUngrab(); setTimeout(() => process.exit(0), 100); });
process.on("SIGTERM", () => { doUngrab(); setTimeout(() => process.exit(0), 100); });

main();
