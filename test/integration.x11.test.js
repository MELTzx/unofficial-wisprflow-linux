"use strict";
/**
 * Integration test: Xvfb + receiver window with an ACTIVE KEYBOARD GRAB.
 *
 * Sanctioned route (Xvfb does not deliver XTEST-faked keystrokes to a
 * focus-only window — proven two directions on :99/:98 in the prior
 * session; XGrabKeyboard delivery IS proven). What we verify end-to-end:
 *
 *  1. daemon inject path: fake transcription session -> inject.inject()
 *     -> x11helper XTEST typing -> receiver window with XGrabKeyboard
 *        receives the exact string (round-trip).
 *  2. hotkey grab fires: XGrabKey-registered chord, XTEST-synthesized
 *     ctrl+alt+space press/release -> daemon hotkey handler gets both edges.
 *
 * Requires: Xvfb + a window that can grab. We use our own x11 client for
 * the receiver (create window, XGrabKeyboard, select KeyPress) — no WM
 * needed on a bare Xvfb.
 *
 * Run: node test/integration.x11.test.js
 * (skips gracefully if Xvfb is not installed)
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO = path.join(__dirname, "..");
const SCRATCH = process.env.HERMES_SCRATCH || path.join(os.tmpdir(), "wispr-int");

function haveXvfb() {
  const r = spawnSync("which", ["Xvfb"], { encoding: "utf8" });
  return r.status === 0;
}

/** Xvfb harness on its own display. */
class Xvfb {
  constructor(n) {
    this.display = `:${n}`;
    this.proc = null;
  }
  start() {
    this.proc = spawn("Xvfb", [this.display, "-screen", "0", "1024x768x24"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    this.proc.stderr.on("data", (d) => { err += d; });
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`Xvfb not ready: ${err}`)), 10000);
      this.proc.on("exit", (code) => {
        clearTimeout(t);
        rej(new Error(`Xvfb exited ${code}: ${err}`));
      });
      // poll for the socket
      const xauthority = `/tmp/.X11-unix/X${this.display.slice(1)}`;
      const iv = setInterval(() => {
        if (fs.existsSync(xauthority)) { clearInterval(iv); clearTimeout(t); setTimeout(() => res(), 300); }
      }, 100);
    });
  }
  stop() {
    if (this.proc) { try { this.proc.kill("SIGTERM"); } catch {} }
    this.proc = null;
  }
  get env() {
    return { ...process.env, DISPLAY: this.display };
  }
}

/** Receiver window with an active keyboard grab, via the x11 lib directly. */
function startReceiver(displayEnv) {
  const src = `
"use strict";
const x11 = require(${JSON.stringify(path.join(REPO, "node_modules", "x11"))});
const lines = [];
function send(o){ process.stdout.write(JSON.stringify(o)+"\\n"); }
x11.createClient((err, d) => {
  if (err) { send({ev:"fatal", msg:err.message}); process.exit(3); }
  const X = d.client, root = d.screen[0].root;
  const win = X.AllocID();
  X.CreateWindow(win, root, 0, 0, 1, 1, 0, 0, 0, 0, { eventMask: x11.eventMask.KeyPress | x11.eventMask.KeyRelease | x11.eventMask.FocusChange });
  X.MapWindow(win);
  X.GrabKeyboard(win, false, 0, 1, 1, (err2) => {
    if (err2) { send({ev:"fatal", msg:"grab keyboard: "+err2.message}); process.exit(3); }
    send({ev:"ready"});
  });
  const keysyms = require(${JSON.stringify(path.join(REPO, "node_modules", "x11", "lib", "keysyms"))});
  let kbMap = null;
  let shiftDown = false;
  X.GetKeyboardMapping(d.min_keycode, d.max_keycode - d.min_keycode + 1, (e3, rows) => {
    if (e3) { send({ev:"fatal", msg:"kbmap"}); process.exit(3); }
    kbMap = rows;
    X.on("event", (ev) => {
      if (ev.name === "KeyPress" || ev.name === "KeyRelease") {
        const row = kbMap[ev.keycode - d.min_keycode] || [];
        const base = row[0];
        if (base === 0xffe1) { shiftDown = (ev.name === "KeyPress"); return; } // Shift: state only, no text
        const sym = shiftDown && row[1] ? row[1] : row[0]; // decode like a real input stack
        const ch = (sym >= 0x20 && sym <= 0x7e) ? String.fromCharCode(sym) :
          sym === 0xff0d ? "\\n" : sym === 0xff09 ? "\\t" :
          "[" + (sym || 0).toString(16) + "]";
        send({ ev: ev.name, ch, keycode: ev.keycode });
      }
    });
  });
});
`;
  const file = path.join(SCRATCH, "receiver.js");
  fs.mkdirSync(SCRATCH, { recursive: true });
  fs.writeFileSync(file, src);
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [file], {
      cwd: REPO, env: displayEnv, stdio: ["ignore", "pipe", "inherit"],
    });
    let buf = "";
    const events = [];
    const waiters = [];
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        events.push(o);
        for (const w of waiters.splice(0)) w();
        if (o.ev === "fatal") { reject(new Error(`receiver fatal: ${o.msg}`)); return; }
        if (o.ev === "ready") resolve({ proc: p, events, waiters });
      }
    });
    p.on("exit", (code) => reject(new Error(`receiver exited ${code}`)));
    setTimeout(() => reject(new Error("receiver timeout")), 15000);
  });
}

/** XTEST key synthesizer for triggering the grabbed hotkey from outside. */
function startKeySynth(displayEnv) {
  const src = `
"use strict";
const x11 = require(${JSON.stringify(path.join(REPO, "node_modules", "x11"))});
const keysyms = require(${JSON.stringify(path.join(REPO, "node_modules", "x11", "lib", "keysyms"))});
function send(o){ process.stdout.write(JSON.stringify(o)+"\\n"); }
x11.createClient((err, d) => {
  if (err) { send({ev:"fatal", msg:err.message}); process.exit(3); }
  const X = d.client;
  X.require("xtest", (e2, ext) => {
    if (e2) { send({ev:"fatal", msg:"no xtest"}); process.exit(4); }
    X.xtest = ext;
    X.GetKeyboardMapping(d.min_keycode, d.max_keycode - d.min_keycode + 1, (e3, rows) => {
      if (e3) { send({ev:"fatal", msg:"kbmap"}); process.exit(4); }
      const kcOf = (name) => {
        const sym = keysyms["XK_"+name]?.code;
        for (let i = 0; i < rows.length; i++) if ((rows[i]||[])[0] === sym) return d.min_keycode + i;
        return 0;
      };
      send({ ev:"ready" });
      process.stdin.setEncoding("utf8");
      let buf = "";
      process.stdin.on("data", (d2) => {
        buf += d2;
        let i;
        while ((i = buf.indexOf("\\n")) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i+1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.cmd === "chord") {
            // press mods, press key, release key, release mods (reverse order)
            const seq = [];
            for (const mod of m.mods) seq.push([kcOf(mod), true]);
            seq.push([kcOf(m.key), true]);
            seq.push([kcOf(m.key), false]);
            for (const mod of [...m.mods].reverse()) seq.push([kcOf(mod), false]);
            for (const [kc, press] of seq) {
              if (!kc) { send({ev:"error", msg:"no keycode for chord"}); continue; }
              X.xtest.FakeInput(press ? 2 : 3, kc, 0, 0, 0, 0);
            }
            X.flush();
            send({ ev:"sent" });
          }
        }
      });
    });
  });
}).on("error", (e) => { send({ev:"fatal", msg:e.message}); process.exit(3); });
`;
  const file = path.join(SCRATCH, "keysynth.js");
  fs.mkdirSync(SCRATCH, { recursive: true });
  fs.writeFileSync(file, src);
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [file], {
      cwd: REPO, env: displayEnv, stdio: ["pipe", "pipe", "inherit"],
    });
    let buf = "";
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.ev === "fatal") { p.kill(); return reject(new Error(`keysynth fatal: ${o.msg}`)); }
        if (o.ev === "ready") resolve({ proc: p });
      }
    });
    p.on("exit", (code) => reject(new Error(`keysynth exited ${code}`)));
    setTimeout(() => reject(new Error("keysynth timeout")), 15000);
  });
}

async function waitFor(predicate, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout waiting for ${what}`);
}

test("integration: hotkey grab fires on XTEST-synthesized chord; typing round-trips into keyboard-grabbed receiver", async (t) => {
  if (!haveXvfb()) { t.skip("Xvfb not installed"); return; }
  const xvfb = new Xvfb(99);
  await xvfb.start();
  t.after(() => xvfb.stop());

  // in-process modules (inject/x11helper) must dial the same display
  process.env.DISPLAY = xvfb.display;
  // pin the session type: selectBackend lets XDG_SESSION_TYPE=wayland win
  // over DISPLAY, so an inherited Wayland login session would route inject()
  // to wtype/ydotool (and fail on GNOME, which lacks the wtype protocol).
  // The X11 test must own its whole environment.
  process.env.XDG_SESSION_TYPE = "x11";
  delete process.env.WAYLAND_DISPLAY;
  const injectMod = require("../src/inject");

  // ORDER MATTERS: the receiver takes an ACTIVE keyboard grab (XGrabKeyboard),
  // which suppresses passive grabs (XGrabKey) while held. So the hotkey part
  // runs FIRST, the receiver only comes up afterwards for the typing part.
  // (On real Xorg the daemon types into the focused window; Xvfb does not
  // deliver XTEST keystrokes to focus-only windows — keyboard grab is the
  // proven route, per the M2 blocker analysis.)

  // --- part 1: hotkey grab fires on XTEST-synthesized ctrl+alt+space ---
  const synth = await startKeySynth(xvfb.env);
  t.after(() => synth.proc.kill());

  const hotkeyEvents = [];
  injectMod.onHotkey((ev) => hotkeyEvents.push(ev));
  const g = await injectMod.grabHotkey("ctrl+alt+space");
  assert.notStrictEqual(g.ev, "error", `grab failed: ${g.msg}`);
  await new Promise((r) => setTimeout(r, 200)); // let grabs settle

  synth.proc.stdin.write(JSON.stringify({ cmd: "chord", mods: ["Control_L", "Alt_L"], key: "space" }) + "\n");
  await waitFor(() => hotkeyEvents.length >= 2, 5000, "hotkey press+release");
  assert.strictEqual(hotkeyEvents[0].state, "press");
  assert.strictEqual(hotkeyEvents[1].state, "release");
  await injectMod.ungrabHotkey().catch(() => {});

  // --- part 2: daemon inject path round-trips text into the receiver ---
  const receiver = await startReceiver(xvfb.env);
  t.after(() => receiver.proc.kill());

  const TEXT = "the quick brown fox says 42!";
  const typed = await injectMod.inject(TEXT, { newline: false });
  assert.strictEqual(typed.chars, TEXT.length);

  const keys = () => receiver.events.filter((e) => e.ev === "KeyPress").map((e) => e.ch).join("");
  await waitFor(() => keys().length >= TEXT.length, 5000, `typed text (got ${JSON.stringify(keys())})`);
  assert.strictEqual(keys(), TEXT); // exact, in order, nothing extra

  // --- part 3: full daemon loop — hotkey press/release drives record ->
  //     commit -> (fake) transcription -> inject -> receiver. The hotkey grab
  //     itself is proven in part 1; here the events are fed to the same
  //     handler the daemon registers, while the receiver holds its grab.
  const os3 = require("node:os");
  const fs3 = require("node:fs");
  const pcmFile = path.join(SCRATCH, "utterance.pcm");
  fs3.writeFileSync(pcmFile, Buffer.alloc(16000 * 2)); // 1s of silence = 2 chunks
  const { createDaemon } = require("../src/daemon");
  const TRANSCRIPT = "cleanroom daemon loop works";
  const sinkLines = [];
  const d = createDaemon({
    cfg: { hotkey: "ctrl+alt+space", hotkey_mode: "hold", audio: { source: `file:${pcmFile}` }, notify: false,
      inject_newline: false, max_rec_seconds: 30 },
    sessionFactory: async () => ({
      waitOpened: async () => {}, sendInit: async () => {}, sendAudio: async () => {},
      sendCommit: async () => {}, end: () => {},
      finalResult: { output: { plaintext: TRANSCRIPT }, status: 1 },
      _statusOnce: null,
    }),
    audioOpener: (s) => require("../src/audio").openAudioSource(s),
    injectApi: injectMod,
    status: require("../src/status").makeStatus({}, {
      sink: { write: (l) => sinkLines.push(l) }, notifier: async () => false,
    }),
    log: () => {},
  });
  d.onHotkeyEvent({ state: "press" });
  await new Promise((r) => setTimeout(r, 150)); // file source emits chunks async
  d.onHotkeyEvent({ state: "release" });
  await waitFor(() => keys().includes(TRANSCRIPT), 8000, `daemon-injected transcript (got ${JSON.stringify(keys())})`);
  assert.ok(sinkLines.some((l) => l.includes(`injected ${TRANSCRIPT.length} chars`)), `status lines: ${sinkLines}`);
  assert.strictEqual(d.state.mode, "idle");

  await injectMod.shutdown();
});
