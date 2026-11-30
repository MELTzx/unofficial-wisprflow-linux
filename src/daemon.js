"use strict";
/**
 * Push-to-talk daemon.
 *
 * State machine: idle -> (hotkey press) recording -> (second press in
 *   hotkey_mode "toggle", key release in "hold") transcribing -> injecting
 *   -> idle. Default hotkey_mode is "toggle"; "hold" is the legacy behavior.
 *   (Wayland D-Bus callers always drive toggle() and are mode-independent.)
 *
 * Safety: max_rec_seconds auto-commits an over-long hold; auth failures
 * (UNAUTHENTICATED / expired token) print "re-login required" and exit(0).
 *
 * createDaemon() takes injectable dependencies so the whole machine is
 * unit-testable without a display, mic, or network. runDaemon() wires the
 * real ones (arecord / x11helper / TranscribeSession) and is what
 * `node src/cli.js daemon` runs.
 */
const auth = require("./auth");
const { loadConfig, ensureDefaultConfig } = require("./config");
const { makeStatus } = require("./status");
const { parseHotkey, hotkeyLabel } = require("./hotkey");
const inject = require("./inject");
const { openAudioSource } = require("./audio");

function isAuthError(err) {
  const s = String(err?.message || err?.details || err || "");
  // bare "16" alone is too greedy — require an auth keyword or explicit code words
  return /unauthenticated|\b401\b|stream rejected: 16|stream closed \(16\)|re-?login|expired token/i.test(s);
}

/**
 * Build the daemon. All deps optional (real ones substituted in runDaemon).
 *   sessionFactory: async ({token, userId}) => session with the TranscribeSession
 *                   surface used below (waitOpened/sendInit/sendAudio/sendCommit/end/finalResult)
 *   audioOpener:    (sourceStr) => source with start()/stop() + "chunk" events
 *   injectApi:      { inject, grabHotkey, onHotkey, shutdown, selectBackend }
 *   status:         makeStatus() object
 *   log:            console.log-ish
 *   onTranscript:   optional (text, {chars, backend}) => void — fired after a
 *                   successful inject (used by the D-Bus service for the
 *                   Wayland extension path; harmless on X11).
 *   onError:        optional (err) => void — non-auth utterance failures.
 *   onStateChange:  optional (state) => void — "recording" | "transcribing" |
 *                   "idle" on every mode transition (drives the recording
 *                   pill's StateChanged D-Bus signal).
 *   onLevel:        optional (level) => void — peak 0..1 at ~20 Hz while
 *                   recording (drives the pill's Level D-Bus signal).
 */
/**
 * Audit B1: neutralize control characters in cloud transcripts before they
 * reach any injection layer or log line. X11 XTEST maps \\n to Return and
 * \\t to Tab (x11helper.js) — a transcript ending "rm -rf ~/x\\n" typed into
 * a focused terminal would execute. Clipboard/uinput paths are equally
 * exposed. Keep printable text (incl. unicode letters) intact.
 */
function sanitizeTranscript(text) {
  return String(text)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")   // C0, DEL, C1 -> space
    .replace(/[\u2028\u2029]/g, " ")                     // line/paragraph separators
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .trim() || " ";
}

function createDaemon({ cfg, sessionFactory, audioOpener, injectApi, status, log = console.log, onExit, onTranscript, onError, onStateChange, onLevel } = {}) {
  const parsed = parseHotkey(cfg.hotkey);
  const label = hotkeyLabel(parsed);
  const state = {
    mode: "idle", // idle | recording | transcribing
    source: null,
    chunks: [],
    capTimer: null,
    stopped: false,
  };

  function clearCap() { if (state.capTimer) { clearTimeout(state.capTimer); state.capTimer = null; } }
  function announce(mode) { if (onStateChange) { try { onStateChange(mode); } catch {} } }

  async function startRecording() {
    if (state.mode !== "idle") return;
    state.mode = "recording";
    state.chunks = [];
    state.lastError = null;
    try {
      state.source = audioOpener(cfg.audio.source);
    } catch (e) {
      status.error(e.message);
      state.mode = "idle";
      state.lastError = e.message;
      return;
    }
    state.source.on("chunk", (b) => state.chunks.push(b));
    state.source.on("error", (e) => { status.error(`audio: ${e.message}`); });
    if (onLevel) state.source.on("level", (v) => { try { onLevel(v); } catch {} });
    try { state.source.start(); } catch (e) { status.error(e.message); state.mode = "idle"; state.lastError = e.message; return; }
    status.recording(label);
    announce("recording");
    clearCap();
    state.capTimer = setTimeout(() => {
      if (state.mode === "recording") {
        log(`[daemon] max_rec_seconds=${cfg.max_rec_seconds} reached — auto-commit`);
        commit();
      }
    }, cfg.max_rec_seconds * 1000);
    state.capTimer.unref?.();
  }

  /**
   * Commit (stop recording) -> transcribe -> inject.
   * Resolves to the injected transcript string, or null when nothing was
   * captured / transcription produced no text / a non-auth error occurred
   * (status.error already reported it). Rejects on re-login-needed.
   * The X11 hotkey path ignores the return value; the Wayland D-Bus path
   * returns it to the extension.
   */
  async function commit() {
    if (state.mode !== "recording") return null;
    clearCap();
    state.mode = "transcribing";
    announce("transcribing");
    const audio = state.chunks.slice();
    let source = state.source;
    state.source = null;
    if (source) { try { await source.stop(); } catch {} }
    if (audio.length === 0) {
      status.info("(no audio captured — nothing sent)");
      state.mode = "idle";
      announce("idle");
      return null;
    }
    status.transcribing();
    let sess = null;
    let injectedText = null;
    try {
      // fresh token check per utterance — JWT may have expired mid-daemon
      let token = auth.loadToken();
      const exp = token ? auth.jwtExpiresAt(token.access_token) : null;
      if (!token) throw new ReLoginError();
      if (exp !== null && exp <= Date.now()) {
        // last-chance silent renewal (M6) before surfacing Relogin to the user
        const nt = await auth.silentRenew(log);
        if (!nt) throw new ReLoginError();
        token = auth.loadToken();
      }
      sess = await sessionFactory({ token, userId: token.user_id });
      // Init must go out IMMEDIATELY (server deadline: 3s). Do NOT wait for
      // waitOpened() — that helper resolves on stream status (i.e. at end);
      // the live-proven ordering is client.js run(): write Init first, gRPC
      // queues the write until TLS connects.
      await sess.sendInit();
      for (const b of audio) await sess.sendAudio([b]);
      await sess.sendCommit();
      // final result arrives via State stream (see client.js); bounded wait
      const t0 = Date.now();
      while (!sess.finalResult && Date.now() - t0 < 25000) {
        if (sess._statusOnce && sess._statusOnce.code !== 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const res = sess.finalResult;
      const rawText = res?.output?.plaintext ?? res?.output?.content ?? null;
      // audit B1: cloud text may carry control characters that injection
      // layers map to real keys (Return/Tab on X11, uinput on Wayland).
      // Neutralize C0/C1/DEL, line separators and bidi/zero-width
      // overrides before anything is typed, pasted, replied or logged.
      const text = rawText === null ? null : sanitizeTranscript(rawText);
      if (!text) {
        const st = sess._statusOnce;
        if (st && st.code !== 0) throw new Error(`stream closed (${st.code}): ${st.details}`);
        status.error("no transcript returned");
        return null;
      }
      const r = await injectApi.inject(text, { newline: !!cfg.inject_newline });
      status.injected(r.chars, text);
      injectedText = text;
      if (onTranscript) { try { onTranscript(text, r); } catch {} }
    } catch (e) {
      if (e instanceof ReLoginError || isAuthError(e)) throw e; // handled by caller
      status.error(`transcription failed: ${e.message}`);
      if (onError) { try { onError(e); } catch {} }
    } finally {
      if (sess) { try { sess.end(); } catch {} }
      if (state.mode === "transcribing") { state.mode = "idle"; announce("idle"); }
    }
    return injectedText;
  }

  class ReLoginError extends Error {
    constructor() { super("re-login required: access token missing or expired"); this.relogin = true; }
  }

  /**
   * Hotkey edge handler (X11 path). Behavior depends on cfg.hotkey_mode:
   *  - "toggle" (default): press starts recording when idle, a second press
   *    commits (record → transcribe → inject); release events are ignored.
   *  - "hold" (legacy): press starts recording, release commits.
   * The Wayland D-Bus path drives toggle() directly and is unaffected.
   */
  function onHotkeyEvent(ev) {
    if (cfg.hotkey_mode === "hold") {
      if (ev.state === "press") startRecording();
      else if (ev.state === "release") commit().catch(fatal);
      return;
    }
    // toggle mode: every press flips the state; release is noise
    if (ev.state === "press") {
      if (state.mode === "idle") startRecording();
      else if (state.mode === "recording") commit().catch(fatal);
      // transcribing: ignored — single utterance at a time (same as toggle())
    }
  }

  /**
   * Toggle semantics for push-BUTTON callers (Wayland / GNOME extension):
   *   idle       -> start recording            -> { status: "recording" }
   *   recording  -> commit + transcribe + wait -> { status: "done", text }
   *                                              or { status: "done", text: null }
   *                                              (nothing captured / no transcript;
   *                                              status.error already reported it)
   *   transcribing -> ignored (single utterance at a time)
   *                 -> { status: "transcribing" }
   * Rejects like commit() on re-login-needed (caller decides how to surface).
   */
  async function toggle() {
    if (state.mode === "idle") {
      await startRecording();
      return state.mode === "recording"
        ? { status: "recording" }
        : { status: "idle", error: state.lastError || "audio source failed to start" };
    }
    if (state.mode === "recording") {
      const text = await commit(); // may reject (auth) — caller handles
      return { status: "done", text: text ?? null };
    }
    return { status: state.mode };
  }

  function fatal(e) {
    if (e instanceof ReLoginError || e.relogin || isAuthError(e)) {
      log("re-login required: node src/cli.js login");
    } else {
      status.error(`fatal: ${e.message}`);
    }
    shutdown().finally(() => { if (onExit) onExit(0); else process.exit(0); });
  }

  async function shutdown() {
    state.stopped = true;
    clearCap();
    if (state.source) { try { await state.source.stop(); } catch {} state.source = null; }
    try { await injectApi.shutdown(); } catch {}
  }

  return { onHotkeyEvent, startRecording, commit, toggle, shutdown, state, _fatal: fatal };
}

/** Real wiring for `node src/cli.js daemon`. */
async function runDaemon({ log = console.log, sourceOverride } = {}) {
  const { cfg, path: cfgPath } = loadConfig();
  ensureDefaultConfig();
  const status = makeStatus(cfg, { sink: process.stdout });

  let token = auth.loadToken();
  if (!token) { log("re-login required: node src/cli.js login"); process.exit(0); }
  let exp = auth.jwtExpiresAt(token.access_token);
  if (exp !== null && exp <= Date.now()) {
    // Token expired: try a silent renewal BEFORE demanding an interactive
    // login. Previously the daemon exited(0) here — exit 0 meant systemd
    // never restarted it, the name left the bus, and the extension's
    // "Renew now" could never reach anything ("daemon not running — cannot
    // renew token"). Renew first, fall back to re-login only if renewal
    // fails (e.g. refresh token also dead).
    log("token expired at startup — attempting silent renewal…");
    const nt = await auth.silentRenew(log);
    if (nt?.access_token) {
      token = nt;
      exp = auth.jwtExpiresAt(nt.access_token);
      log("token renewed at startup — continuing");
    } else {
      log("re-login required: node src/cli.js login (silent renewal failed)");
      process.exit(0);
    }
  }

  const sel = inject.selectBackend(process.env, inject.probeSystem());
  // Wayland (GNOME): no X11 grab — the Shell extension owns the hotkey and
  // calls us over session D-Bus (see src/dbus.js). Injection likewise lives
  // in the extension (clipboard+Ctrl+V), so this mode must NOT also type via
  // x11/ydotool — see the noop injectApi in runDaemonWayland.
  if (inject.isWaylandSession(process.env)) {
    return runDaemonWayland({ cfg, cfgPath, sel, log, sourceOverride, status });
  }
  if (!sel.backend) {
    status.error(`${sel.why}\n${sel.hint || ""}`.trim());
    process.exit(1);
  }
  if (sel.backend !== "x11") {
    status.error(
      `global hotkey grab requires an X11 session (current: ${sel.why}).\n` +
      `On GNOME choose "GNOME on Xorg" at the login screen, then re-run.\n` +
      `(Wayland text injection via ${/ydotool|wtype/.exec(sel.why)?.[0] ?? "ydotool/wtype"} is supported by the inject module.)`);
    process.exit(1);
  }

  const { loadRoot } = require("./proto");
  const client = require("./client");
  const root = await loadRoot();

  const sessionFactory = async ({ token: t, userId }) =>
    new client.TranscribeSession(root, t.access_token, { userId });

  const audioOpener = (srcStr) => openAudioSource(sourceOverride || srcStr);

  const d = createDaemon({ cfg, sessionFactory, audioOpener, injectApi: inject, status, log });
  inject.onHotkey(d.onHotkeyEvent);
  log(`wispr-cleanroom daemon — hotkey ${hotkeyLabel(parseHotkey(cfg.hotkey))} (config: ${cfgPath})`);
  try {
    const g = await inject.grabHotkey(cfg.hotkey);
    if (g.ev === "error") {
      status.error(`${g.msg} — pick another hotkey in ${cfgPath}`);
      process.exit(1);
    }
  } catch (e) {
    status.error(`hotkey grab failed: ${e.message}`);
    process.exit(1);
  }
  status.info(`ready on ${sel.why} — ${
    cfg.hotkey_mode === "hold"
      ? "hold the hotkey, speak, release to transcribe"
      : "press to start, press again to transcribe"
  }`);

  const stop = (sig) => {
    log(`[daemon] ${sig} — shutting down`);
    d.shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  return d;
}

/**
 * Wayland wiring: no X11 grab, no direct typing — the GNOME Shell extension
 * owns the global hotkey and injects the transcript via clipboard+Ctrl+V.
 * This daemon serves ToggleDictation() on the session bus and runs the
 * audio + cloud pipeline. ydotool/wtype remain the non-GNOME fallback
 * (src/inject.js, used by the CLI `transcribe`/`mic` paths).
 */
async function runDaemonWayland({ cfg, cfgPath, sel, log, sourceOverride, status }) {
  const { loadRoot } = require("./proto");
  const client = require("./client");
  const { startDbusService, BUS_NAME } = require("./dbus");
  const root = await loadRoot();

  const sessionFactory = async ({ token: t, userId }) =>
    new client.TranscribeSession(root, t.access_token, { userId });
  const audioOpener = (srcStr) => openAudioSource(sourceOverride || srcStr);

  let dead = false; // set when a D-Bus caller hit a relogin error -> exit 0
  const d = createDaemon({
    cfg, sessionFactory, audioOpener, status, log,
    // Injection is owned by the GNOME extension (clipboard+Ctrl+V). If the
    // daemon also injected via x11/ydotool the transcript would be typed
    // twice. The extension receives the text in the ToggleDictation reply.
    injectApi: {
      inject: async (text) => ({ backend: "gnome-extension", chars: text.length }),
      shutdown: async () => {},
    },
    onError: (e) => { try { svc?.iface?.Fail(String(e.message || e)); } catch {} },
    onStateChange: (s) => { try { svc?.iface?.emitState(s); } catch {} },
    onLevel: (v) => { try { svc?.iface?.emitLevel(v); } catch {} },
  });
  // M7 GUI surface: token diagnostics + manual renew, exposed to the D-Bus
  // interface via the daemonApi. Returns status strings only — never token
  // material ("ok|critical|expired <iso-expiry> <email>" / "none" /
  // "renewed"|"not-needed"|"failed: …").
  d.tokenInfo = () => {
    // audit D-3: state + expiry only. The account email was previously
    // disclosed to any session-bus caller; it stays in CLI diagnostics.
    const t = auth.loadToken();
    if (!t?.access_token) return "none";
    const exp = auth.jwtExpiresAt(t.access_token);
    if (exp === null) return "ok unknown";
    const days = (exp - Date.now()) / 86400000;
    const state = days <= 0 ? "expired" : days < 1 ? "critical" : "ok";
    return `${state} ${new Date(exp).toISOString()}`;
  };
  // GUI "Renew now" (panel + prefs): silent renewal first; if the server
  // refuses (fully expired pair — exactly the case the GUI needs to handle),
  // run the interactive device-code login from the daemon itself: xdg-open
  // the approval URL, poll, save. The user approves in the browser; the
  // daemon (and any live session factory) picks up the fresh token. This is
  // the same flow `node src/cli.js login` runs — now reachable from the GUI.
  let loginInFlight = null;
  d.renewToken = async () => {
    const t = auth.loadToken();
    const exp = t?.access_token ? auth.jwtExpiresAt(t.access_token) : null;
    if (exp !== null && exp - Date.now() >= auth.REFRESH_MARGIN_MS) return "not-needed";
    if (loginInFlight) return "login already in progress — approve it in the browser";
    const nt = await auth.silentRenew(log);
    if (nt) return "renewed";
    loginInFlight = (async () => {
      try {
        const it = await auth.deviceLogin(log, {
          onUrl: async (url) => {
            const { spawn } = require("child_process");
            await new Promise((res) => {
              const p = spawn("xdg-open", [url], { stdio: "ignore", detached: true });
              p.on("error", () => res()); p.on("spawn", () => res());
              p.unref();
            });
          },
        });
        return it ? "renewed (browser login)" : "failed";
      } catch (e) {
        log(`[daemon] GUI login failed: ${e.message}`);
        return `failed: ${e.message}`;
      } finally {
        loginInFlight = null;
      }
    })();
    return loginInFlight;
  };

  const svc = await startDbusService({
    daemonApi: d,
    log,
    onFatal: () => { dead = true; }, // ToggleDictation rejected (auth) -> exit
    onReconnect: (n) => { try { svc?.iface?.emitState(d.state?.mode ?? "idle"); } catch {} },
  });
  // note: svc.iface is a live getter — after a bus restart it points at the
  // new connection, so the daemonApi hooks above need no re-wiring.
  d._dbusIface = svc.iface;

  const probes = inject.probeSystem();
  log(`wispr-cleanroom daemon (Wayland/D-Bus mode) — name ${BUS_NAME} on the session bus (config: ${cfgPath})`);
  if (!probes.ydotool && !probes.wtype) {
    log("[wayland] note: no ydotool/wtype found — fine with the GNOME extension " +
        "(it injects via clipboard+Ctrl+V); for non-GNOME Wayland see README");
  }
  status.info(`ready — toggle dictation from the GNOME extension (D-Bus ${BUS_NAME})`);

  // M6: proactive token renewal — silent browserless refresh (device/complete
  // route) whenever the JWT enters its 24h expiry window, so dictation never
  // dies at token expiry. Per-utterance loadToken() re-reads the file, so a
  // successful renewal immediately arms the next dictation.
  const refreshToken = async () => {
    try {
      const t = auth.loadToken();
      if (!t?.access_token) return;
      const exp = auth.jwtExpiresAt(t.access_token);
      if (exp !== null && exp - Date.now() < auth.REFRESH_MARGIN_MS) {
        const nt = await auth.silentRenew(log);
        if (!nt && exp <= Date.now()) {
          status.error("[auth] token expired and silent renewal failed — next dictation will ask for relogin");
        }
      }
    } catch {}
  };
  const tokenTimer = setInterval(refreshToken, 6 * 3600 * 1000);
  tokenTimer.unref?.();
  const tokenKick = setTimeout(refreshToken, 3000); // heal an already-stale token at startup
  tokenKick.unref?.();

  const stop = (sig) => {
    log(`[daemon] ${sig} — shutting down`);
    clearInterval(tokenTimer); clearTimeout(tokenKick);
    d.shutdown().finally(async () => { await svc.stop(); process.exit(0); });
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  // if a relogin error surfaced via D-Bus, exit once the reply is out
  const exitPoll = setInterval(() => { if (dead) { clearInterval(exitPoll); stop("relogin"); } }, 250);
  exitPoll.unref?.();
  return d;
}

module.exports = { createDaemon, runDaemon, runDaemonWayland, isAuthError };
