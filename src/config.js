"use strict";
/**
 * Config load/save for the daemon: ~/.config/wispr-cleanroom/config.json
 * Schema (all optional, defaults shown):
 * {
 *   "hotkey": "ctrl+alt+space",
 *   "hotkey_mode": "toggle",    // "toggle" (press to start, press again to
 *                               //  transcribe) | "hold" (press-and-hold)
 *   "backend": "auto" | "x11" | "wayland-ydotool" | "wayland-wtype" | ...,
 *   "audio": { "source": "auto" | "arecord:<device>" | "pw-cat" | "file:<path>" },
 *   "notify": true,           // notify-send in addition to console
 *   "inject_newline": false,  // append \n after transcript
 *   "max_rec_seconds": 60,
 *   "basetenKey": "",         // required for cloud transcription; see README
 *   "log_transcript": false   // log transcript fragments in status lines (audit D-2)
 * }
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const { parseHotkey } = require("./hotkey");

const DEFAULTS = Object.freeze({
  hotkey: "ctrl+alt+space",
  hotkey_mode: "toggle",
  backend: "auto",
  audio: { source: "auto" },
  notify: true,
  inject_newline: false,
  max_rec_seconds: 60,
  basetenKey: "",            // your own Baseten API key (never commit it)
  log_transcript: false,     // audit D-2: log transcript fragments (default off)
});

function configDir() {
  const dir = process.env.WISPR_CLEANROOM_CONFIG ||
    path.join(os.homedir(), ".config", "wispr-cleanroom");
  return dir;
}
function configPath() { return path.join(configDir(), "config.json"); }

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    // audit CFG-01: never let JSON keys touch the prototype chain
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (v && typeof v === "object" && !Array.isArray(v) &&
        base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/** Load + validate; fills defaults; throws with actionable message on bad config. */
function loadConfig(p = configPath()) {
  let user = {};
  if (fs.existsSync(p)) {
    let raw;
    try { raw = fs.readFileSync(p, "utf8"); }
    catch (e) { throw new Error(`config unreadable: ${e.message}`); }
    try { user = JSON.parse(raw); }
    catch (e) {
      throw new Error(`config parse error in ${p}: ${e.message}` +
        ` — fix or delete the file (daemon falls back to defaults otherwise)`);
    }
  }
  const cfg = deepMerge(DEFAULTS, user);
  // validate hotkey eagerly so the daemon fails fast with a good message
  let parsed;
  try { parsed = parseHotkey(cfg.hotkey); }
  catch (e) { throw new Error(`config ${p}: ${e.message}`); }
  if (typeof cfg.max_rec_seconds !== "number" || cfg.max_rec_seconds < 1 || cfg.max_rec_seconds > 600) {
    throw new Error(`config ${p}: max_rec_seconds must be 1..600`);
  }
  if (cfg.hotkey_mode !== "toggle" && cfg.hotkey_mode !== "hold") {
    throw new Error(
      `config ${p}: hotkey_mode must be "toggle" or "hold" (got ${JSON.stringify(cfg.hotkey_mode)})` +
      ` — set "hotkey_mode": "hold" for press-and-hold, or remove the key to use toggle`);
  }
  return { cfg, parsedHotkey: parsed, path: p, existed: fs.existsSync(p) };
}

/** Write the default config if none exists; returns path written or null. */
function ensureDefaultConfig(p = configPath()) {
  if (fs.existsSync(p)) return null;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(DEFAULTS, null, 2) + "\n", { mode: 0o600 });
  return p;
}

module.exports = { loadConfig, ensureDefaultConfig, configPath, DEFAULTS, deepMerge };