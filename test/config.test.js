"use strict";
/** Unit tests: config loader (node:test; uses tmp dirs, no network). */
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadConfig, ensureDefaultConfig, configPath, DEFAULTS, deepMerge } = require("../src/config");

function tmpCfg(name, obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-cfg-"));
  const p = path.join(dir, "config.json");
  if (obj !== undefined) fs.writeFileSync(p, typeof obj === "string" ? obj : JSON.stringify(obj));
  return p;
}

test("defaults when file missing", () => {
  const { cfg, existed } = loadConfig(tmpCfg("missing"));
  assert.strictEqual(existed, false);
  assert.strictEqual(cfg.hotkey, DEFAULTS.hotkey);
  assert.strictEqual(cfg.backend, "auto");
  assert.strictEqual(cfg.audio.source, "auto");
  assert.strictEqual(cfg.notify, true);
  assert.strictEqual(cfg.max_rec_seconds, 60);
});

test("partial user config merges over defaults", () => {
  const { cfg } = loadConfig(tmpCfg("partial", { hotkey: "mod+k", max_rec_seconds: 30 }));
  assert.strictEqual(cfg.hotkey, "mod+k");
  assert.strictEqual(cfg.max_rec_seconds, 30);
  assert.strictEqual(cfg.notify, true); // untouched default
  assert.deepStrictEqual(cfg.audio, { source: "auto" }); // deep default intact
});

test("deep merge: nested objects merge, not replace", () => {
  const m = deepMerge({ a: { x: 1, y: 2 } }, { a: { y: 9 } });
  assert.deepStrictEqual(m, { a: { x: 1, y: 9 } });
});

test("invalid hotkey -> actionable error mentioning the file", () => {
  assert.throws(() => loadConfig(tmpCfg("badkey", { hotkey: "not+a+real+key" })), /config .*: /);
  assert.throws(() => loadConfig(tmpCfg("badkey2", { hotkey: 42 })), /hotkey/);
});

test("malformed JSON -> parse error with fix hint", () => {
  assert.throws(() => loadConfig(tmpCfg("badjson", "{oops")), /parse error|fix or delete/);
});

test("max_rec_seconds bounds enforced", () => {
  assert.throws(() => loadConfig(tmpCfg("cap0", { max_rec_seconds: 0 })), /max_rec_seconds/);
  assert.throws(() => loadConfig(tmpCfg("cap999", { max_rec_seconds: 9999 })), /max_rec_seconds/);
  assert.throws(() => loadConfig(tmpCfg("capstr", { max_rec_seconds: "60" })), /max_rec_seconds/);
  const ok = loadConfig(tmpCfg("cap1", { max_rec_seconds: 1 }));
  assert.strictEqual(ok.cfg.max_rec_seconds, 1);
});

test("parsedHotkey is populated for the daemon", () => {
  const { parsedHotkey } = loadConfig(tmpCfg("parsed"));
  assert.strictEqual(parsedHotkey.canonical, "ctrl+alt+space");
});

test("ensureDefaultConfig writes once, 0600, not twice", () => {
  const p = tmpCfg("ensure", undefined);
  if (fs.existsSync(p)) fs.rmSync(p);
  assert.strictEqual(ensureDefaultConfig(p), p);
  assert.strictEqual(ensureDefaultConfig(p), null); // second call: no-op
  const st = fs.statSync(p);
  assert.strictEqual(st.mode & 0o777, 0o600);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(p, "utf8")), DEFAULTS);
});

test("configPath respects WISPR_CLEANROOM_CONFIG", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-env-"));
  const prev = process.env.WISPR_CLEANROOM_CONFIG;
  try {
    process.env.WISPR_CLEANROOM_CONFIG = dir;
    assert.strictEqual(configPath(), path.join(dir, "config.json"));
  } finally { prev === undefined ? delete process.env.WISPR_CLEANROOM_CONFIG : (process.env.WISPR_CLEANROOM_CONFIG = prev); }
});

test("hotkey_mode defaults to \"toggle\"", () => {
  const { cfg } = loadConfig(tmpCfg("mode-default"));
  assert.strictEqual(cfg.hotkey_mode, "toggle");
  assert.strictEqual(DEFAULTS.hotkey_mode, "toggle");
});

test("hotkey_mode accepts toggle and hold; rejects anything else with a hint", () => {
  assert.strictEqual(loadConfig(tmpCfg("m1", { hotkey_mode: "toggle" })).cfg.hotkey_mode, "toggle");
  assert.strictEqual(loadConfig(tmpCfg("m2", { hotkey_mode: "hold" })).cfg.hotkey_mode, "hold");
  assert.throws(() => loadConfig(tmpCfg("m3", { hotkey_mode: "press" })), /hotkey_mode must be "toggle" or "hold"/);
  assert.throws(() => loadConfig(tmpCfg("m4", { hotkey_mode: 1 })), /hotkey_mode/);
  // error mentions the config file and the fix
  assert.throws(() => loadConfig(tmpCfg("m5", { hotkey_mode: "TOGGLE" })), (e) =>
    /config .*config\.json/.test(e.message) && /"hotkey_mode": "hold"/.test(e.message));
});
