"use strict";
/**
 * Push-to-talk daemon.
 *
 * State machine: idle -> (hotkey press) recording -> (release) transcribing
 *   -> injecting -> idle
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
 */
function createDaemon({ cfg, sessionFactory, audioOpener, injectApi, status, log = console.log, onExit } = {}) {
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

  async function startRecording() {
    if (state.mode !== "idle") return;
    state.mode = "recording";
    state.chunks = [];
    try {
      state.source = audioOpener(cfg.audio.source);
    } catch (e) {
      status.error(e.message);
      state.mode = "idle";
      return;
    }
    state.source.on("chunk", (b) => state.chunks.push(b));
    state.source.on("error", (e) => { status.error(`audio: ${e.message}`); });
    try { state.source.start(); } catch (e) { status.error(e.message); state.mode = "idle"; return; }
    status.recording(label);
    clearCap();
    state.capTimer = setTimeout(() => {
      if (state.mode === "recording") {
        log(`[daemon] max_rec_seconds=${cfg.max_rec_seconds} reached — auto-commit`);
        commit();
      }
    }, cfg.max_rec_seconds * 1000);
    state.capTimer.unref?.();
  }

  async function commit() {
    if (state.mode !== "recording") return;
    clearCap();
    state.mode = "transcribing";
    const audio = state.chunks.slice();
    let source = state.source;
    state.source = null;
    if (source) { try { await source.stop(); } catch {} }
    if (audio.length === 0) {
      status.info("(no audio captured — nothing sent)");
      state.mode = "idle";
      return;
    }
    status.transcribing();
    let sess = null;
    try {
      // fresh token check per utterance — JWT may have expired mid-daemon
      const token = auth.loadToken();
      const exp = token ? auth.jwtExpiresAt(token.access_token) : null;
      if (!token || (exp !== null && exp <= Date.now())) throw new ReLoginError();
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
      const text = res?.output?.plaintext ?? res?.output?.content ?? null;
      if (!text) {
        const st = sess._statusOnce;
        if (st && st.code !== 0) throw new Error(`stream closed (${st.code}): ${st.details}`);
        status.error("no transcript returned");
        return;
      }
      const r = await injectApi.inject(text, { newline: !!cfg.inject_newline });
      status.injected(r.chars, text);
    } catch (e) {
      if (e instanceof ReLoginError || isAuthError(e)) throw e; // handled by caller
      status.error(`transcription failed: ${e.message}`);
    } finally {
      if (sess) { try { sess.end(); } catch {} }
      if (state.mode === "transcribing") state.mode = "idle";
    }
  }

  class ReLoginError extends Error {
    constructor() { super("re-login required: access token missing or expired"); this.relogin = true; }
  }

  function onHotkeyEvent(ev) {
    if (ev.state === "press") startRecording();
    else if (ev.state === "release") commit().catch(fatal);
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

  return { onHotkeyEvent, startRecording, commit, shutdown, state, _fatal: fatal };
}

/** Real wiring for `node src/cli.js daemon`. */
async function runDaemon({ log = console.log, sourceOverride } = {}) {
  const { cfg, path: cfgPath } = loadConfig();
  ensureDefaultConfig();
  const status = makeStatus(cfg, { sink: process.stdout });

  const token = auth.loadToken();
  if (!token) { log("re-login required: node src/cli.js login"); process.exit(0); }
  const exp = auth.jwtExpiresAt(token.access_token);
  if (exp !== null && exp <= Date.now()) { log("re-login required: node src/cli.js login"); process.exit(0); }

  const sel = inject.selectBackend(process.env, inject.probeSystem());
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
  status.info(`ready on ${sel.why} — hold the hotkey, speak, release to transcribe`);

  const stop = (sig) => {
    log(`[daemon] ${sig} — shutting down`);
    d.shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  return d;
}

module.exports = { createDaemon, runDaemon, isAuthError };
