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
    this._daemon = daemonApi; // { toggle, state, shutdown, tokenInfo?, renewToken? }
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

  /**
   * M7 GUI: trigger a silent token renewal (M6 path). Returns a status
   * string for the prefs UI: "renewed" | "not-needed" | "failed: <reason>".
   * Never returns or logs token material.
   */
  async RenewToken() {
    if (typeof this._daemon.renewToken !== "function")
      throw new dbus.DBusError(`${BUS_NAME}.Error`, "daemon does not support token renewal");
    try {
      // single-value outSignature: return the string, not an array
      return String(await this._daemon.renewToken());
    } catch (e) {
      throw new dbus.DBusError(`${BUS_NAME}.Error`, String(e?.message || e));
    }
  }

  /**
   * M7 GUI: token metadata for the diagnostics row. Returns
   * "ok <iso-expiry> <email-or-empty>" or "none". Expiry/timestamps only —
   * never token material.
   */
  TokenInfo() {
    if (typeof this._daemon.tokenInfo !== "function")
      throw new dbus.DBusError(`${BUS_NAME}.Error`, "daemon does not report token info");
    return String(this._daemon.tokenInfo());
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
    RenewToken: { inSignature: "", outSignature: "s" },
    TokenInfo: { inSignature: "", outSignature: "s" },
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
 *   reconnect: bool (default true) — auto-reconnect + re-own the name when
 *     the session bus dies/restarts (M6). Retries with exponential backoff
 *     (reconnectDelayMs doubling up to reconnectMaxMs) until the bus is back.
 *   onReconnect: (n) => void — fired after a successful re-own.
 * Resolves { bus, iface, stop, reconnects } once the name is owned.
 * `bus`/`iface` are live getters: after a reconnect they point at the new
 * connection (the same daemonApi keeps working unchanged).
 */
async function startDbusService({
  daemonApi,
  sessionFactory = () => dbus.sessionBus(),
  log = () => {},
  onFatal = null,
  reconnect = true,
  reconnectDelayMs = 2000,
  reconnectMaxMs = 30000,
  onReconnect = null,
  healthIntervalMs = 60000,
} = {}) {
  let stopping = false;
  let active = null; // { bus, iface }
  let attempt = 0;
  let reconnectCount = 0;
  let reconnectTimer = null;

  async function connectOnce() {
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
      // Audit A-F2: DO_NOT_QUEUE alone (no ALLOW_REPLACEMENT) — the name
      // cannot be stolen by a same-session impostor while we run. Reconnect
      // and systemd-restart flows are unaffected (socket close releases the
      // name; a fresh connection re-requests it as PRIMARY_OWNER).
      reply = await bus.requestName(BUS_NAME, dbus.NameFlag.DO_NOT_QUEUE);
    } catch (e) {
      try { bus.disconnect(); } catch {}
      throw e;
    }
    if (reply !== dbus.RequestNameReply.PRIMARY_OWNER) {
      try { bus.disconnect(); } catch {}
      throw new Error(`another daemon already owns ${BUS_NAME} (reply ${reply})`);
    }
    return { bus, iface };
  }

  async function stopActive() {
    if (!active) return;
    const a = active;
    active = null;
    // releaseName on an already-dead bus never replies — race it with a cap
    await Promise.race([
      (async () => { try { await a.bus.releaseName(BUS_NAME); } catch {} })(),
      new Promise((r) => setTimeout(r, 1500)),
    ]).catch(() => {});
    try { a.bus.disconnect(); } catch {}
  }

  function wire(bus) {
    let fired = false;
    bus.on("error", (e) => {
      if (fired || stopping) return;
      fired = true;
      scheduleReconnect(String(e?.code || e?.message || "connection error"));
    });
  }

  // Idle daemons never write, and dbus-next only forwards stream *errors*
  // (not EOF) to the bus, so a killed bus daemon can go unnoticed for hours.
  // Health poll: GetId round-trip on a short race — a dead/closed stream
  // throws on send, a wedged bus times out; both trigger the reconnect path.
  const MessageCtor = dbus.Message;
  let healthTimer = null;
  function startHealthPoll(intervalMs = healthIntervalMs) {
    if (!reconnect) return;
    healthTimer = setInterval(async () => {
      if (stopping || !active || attempt > 0 || reconnectTimer) return;
      const bus = active.bus;
      try {
        const msg = new MessageCtor({
          path: "/org/freedesktop/DBus",
          destination: "org.freedesktop.DBus",
          interface: "org.freedesktop.DBus",
          member: "GetId",
        });
        await Promise.race([
          bus.call(msg),
          new Promise((_, rej) => setTimeout(() => rej(new Error("health check timeout")), 10000)),
        ]);
      } catch (e) {
        scheduleReconnect(`health check failed: ${e.message}`);
      }
    }, intervalMs);
    healthTimer.unref?.();
  }

  function scheduleReconnect(reason) {
    if (stopping || !reconnect) return;
    const delay = Math.min(reconnectDelayMs * 2 ** attempt, reconnectMaxMs);
    attempt += 1;
    log(`[dbus] connection lost (${reason}) — reconnect attempt ${attempt} in ${delay}ms`);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { tryReconnect().catch(() => {}); }, delay);
    reconnectTimer.unref?.();
  }

  async function tryReconnect() {
    if (stopping) return;
    try {
      const next = await connectOnce();
      if (stopping) { try { next.bus.disconnect(); } catch {} return; }
      // the old bus is dead — drop it without releaseName (nothing to release on)
      if (active) { try { active.bus.disconnect(); } catch {} }
      active = next;
      attempt = 0;
      reconnectCount += 1;
      log(`[dbus] reconnected and re-owned ${BUS_NAME}`);
      if (onReconnect) { try { onReconnect(reconnectCount); } catch {} }
      wire(next.bus);
    } catch (e) {
      scheduleReconnect(e.message);
    }
  }

  active = await connectOnce();
  wire(active.bus);
  startHealthPoll();
  log(`[dbus] serving ${BUS_NAME} at ${OBJECT_PATH}`);

  const handle = {
    get bus() { return active?.bus ?? null; },
    get iface() { return active?.iface ?? null; },
    get reconnects() { return reconnectCount; },
    async stop() {
      stopping = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
      await stopActive();
    },
  };
  return handle;
}

module.exports = {
  startDbusService,
  WisprCleanroomInterface,
  BUS_NAME,
  OBJECT_PATH,
  IFACE_NAME,
};
