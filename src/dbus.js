"use strict";
/**
 * Session D-Bus service for Wayland (and headless) operation — the bridge
 * between the GNOME Shell extension (hotkey + injection owner) and the
 * daemon's audio/cloud pipeline.
 *
 * Bus name:   dev.bravix.WisprCleanroom
 * Object:     /dev/bravix/WisprCleanroom
 * Interface:  dev.bravix.WisprCleanroom
 *
 *   ToggleDictation()      -> (status:s, text:s)   press-to-toggle: idle ->
 *     recording; recording -> done(+transcript); transcribing -> echo state.
 *     Extension injects `text` when status == "done" && text != "".
 *   Status property (read) -> "idle" | "recording" | "transcribing"
 *   Fail(error:s) signal   -> emitted on utterance errors so the extension
 *                             can surface them (notify/osd).
 *   StateChanged(state:s) signal -> "recording" | "transcribing" | "idle" on
 *                             every daemon mode transition (the recording
 *                             pill shows/hides off this).
 *   Level(level:d) signal  -> peak audio level 0..1 while recording, ~20 Hz
 *                             max (live waveform data for the pill). Tiny
 *                             payload; dbus-next emits regardless of
 *                             subscribers — the bus daemon discards
 *                             unsubscribed signals cheaply.
 *
 * Auth failure (expired token) is returned as a D-Bus error
 * dev.bravix.WisprCleanroom.Relogin so the extension can show a persistent
 * notification instead of silently dropping the keypress.
 *
 * Everything is dependency-injected (bus factory, daemon api) so the whole
 * surface is unit-testable against a mock bus without a real D-Bus daemon.
 */
const dbus = require("dbus-next");

const BUS_NAME = "dev.bravix.WisprCleanroom";
const OBJECT_PATH = "/dev/bravix/WisprCleanroom";
const IFACE_NAME = "dev.bravix.WisprCleanroom";

class WisprCleanroomInterface extends dbus.interface.Interface {
  constructor(daemonApi, { log = () => {}, onFatal = null } = {}) {
    super(IFACE_NAME);
    this._daemon = daemonApi; // { toggle, state, shutdown }
    this._log = log;
    this._onFatal = onFatal; // (err) => void — relogin/fatal hook
  }

  async ToggleDictation() {
    let r;
    try {
      r = await this._daemon.toggle();
    } catch (e) {
      this._log(`[dbus] toggle failed: ${e.message}`);
      if (this._onFatal) { try { this._onFatal(e); } catch {} }
      throw new dbus.DBusError(
        isAuthish(e) ? `${BUS_NAME}.Relogin` : `${BUS_NAME}.Error`,
        String(e?.message || e),
      );
    }
    return [r.status, r.text ?? ""];
  }

  /** signal: non-fatal utterance errors (extension surfaces them) */
  Fail(error) {
    return error;
  }

  /** signal: daemon mode transition — recording | transcribing | idle */
  StateChanged(state) {
    return state;
  }

  /** signal: peak audio level 0..1 while recording (~20 Hz max) */
  Level(level) {
    return level;
  }

  /**
   * Emit StateChanged (bound to this interface). Called by the daemon wiring
   * on every mode transition. Safe when not exported.
   */
  emitState(state) {
    try { this.StateChanged(state); } catch (e) { this._log(`[dbus] StateChanged emit failed: ${e.message}`); }
  }

  /**
   * Emit Level (bound to this interface), throttled to maxRateHz with
   * peak-hold coalescing: audio bursts (arecord flushes several 50 ms
   * frames per stdout tick) are folded to their max so the waveform never
   * misses a loud frame, while the bus sees at most maxRateHz signals.
   * Called from the audio source's "level" tap while recording. Safe when
   * not exported.
   */
  emitLevel(level, maxRateHz = 20) {
    const now = Date.now();
    const windowMs = 1000 / maxRateHz;
    this._pendingLevel = this._pendingLevel === undefined
      ? level : Math.max(this._pendingLevel, level);
    if (this._lastLevelAt !== undefined && now - this._lastLevelAt < windowMs) return;
    const v = this._pendingLevel;
    this._pendingLevel = undefined;
    this._lastLevelAt = now;
    try { this.Level(v); } catch (e) { this._log(`[dbus] Level emit failed: ${e.message}`); }
  }

  get Status() {
    return this._daemon.state?.mode ?? "idle";
  }
}

// decorator-free member registration (Node has no decorator syntax yet)
WisprCleanroomInterface.configureMembers({
  methods: {
    ToggleDictation: { inSignature: "", outSignature: "ss" },
  },
  properties: {
    Status: { signature: "s", access: "read" },
  },
  signals: {
    Fail: { signature: "s" },
    StateChanged: { signature: "s" },
    Level: { signature: "d" },
  },
});

function isAuthish(e) {
  const s = String(e?.message || e || "");
  return /re-?login|unauthenticated|expired token/i.test(s);
}

/**
 * Start the D-Bus service. deps:
 *   daemonApi: { toggle, state, shutdown }  (createDaemon() return)
 *   sessionFactory: () => MessageBus  (injectable for tests)
 *   log: console.log-ish
 *   onFatal: (err) => void  — relogin errors (caller typically exits)
 * Resolves { bus, iface, stop } once the name is owned.
 */
async function startDbusService({
  daemonApi,
  sessionFactory = () => dbus.sessionBus(),
  log = () => {},
  onFatal = null,
} = {}) {
  const bus = sessionFactory();
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("D-Bus connect timeout (10s)")), 10000);
      bus.once("connect", () => { clearTimeout(t); resolve(); });
      bus.once("error", (e) => { clearTimeout(t); reject(e); });
    });
  } catch (e) {
    try { bus.disconnect(); } catch {}
    throw e;
  }

  const iface = new WisprCleanroomInterface(daemonApi, { log, onFatal });
  bus.export(OBJECT_PATH, iface);

  let reply;
  try {
    reply = await bus.requestName(BUS_NAME, dbus.NameFlag.ALLOW_REPLACEMENT | dbus.NameFlag.DO_NOT_QUEUE);
  } catch (e) {
    try { bus.disconnect(); } catch {}
    throw e;
  }
  if (reply !== dbus.RequestNameReply.PRIMARY_OWNER) {
    try { bus.disconnect(); } catch {}
    throw new Error(`another daemon already owns ${BUS_NAME} (reply ${reply})`);
  }
  log(`[dbus] serving ${BUS_NAME} at ${OBJECT_PATH}`);

  async function stop() {
    try { await bus.releaseName(BUS_NAME); } catch {}
    try { bus.disconnect(); } catch {}
  }
  return { bus, iface, stop };
}

module.exports = {
  startDbusService,
  WisprCleanroomInterface,
  BUS_NAME,
  OBJECT_PATH,
  IFACE_NAME,
};
