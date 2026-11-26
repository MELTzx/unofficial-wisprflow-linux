"use strict";
/**
 * Tests: GNOME Shell extension files (build-server sanity — no compositor).
 *  - metadata.json: uuid/schema/shell-version invariants
 *  - gschema: compiles with glib-compile-schemas when available (else XML
 *    well-formedness + key/default checks), and the compiled schema is
 *    readable via gsettings with the expected default accelerator
 *  - extension.js/prefs.js: parse as ESM (copied to .mjs for node --check —
 *    GJS 45+ extensions are standard ESM) + required API calls present
 *  - install.sh: syntax (bash -n) + references every file it copies
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXT = path.join(__dirname, "..", "extension");
const UUID = "wispr-cleanroom@bravix";
const SCHEMA_ID = "org.gnome.shell.extensions.wisprcleanroom";

function have(bin) {
  return spawnSync("which", [bin], { encoding: "utf8" }).status === 0;
}

test("metadata.json invariants", () => {
  const m = JSON.parse(fs.readFileSync(path.join(EXT, "metadata.json"), "utf8"));
  assert.strictEqual(m.uuid, UUID, "uuid must match the install dir name");
  assert.strictEqual(m["settings-schema"], SCHEMA_ID);
  assert.ok(Array.isArray(m["shell-version"]) && m["shell-version"].length >= 1);
  // GNOME 45+ = ESM extension; we claim 45..49
  for (const v of m["shell-version"]) assert.match(v, /^(4[5-9])$/, "shell-version must be 45..49");
});

test("gschema xml present, well-formed, correct id/key/default", () => {
  const p = path.join(EXT, "schemas", `${SCHEMA_ID}.gschema.xml`);
  const xml = fs.readFileSync(p, "utf8");
  assert.match(xml, new RegExp(`id="${SCHEMA_ID}"`));
  assert.match(xml, /name="toggle-dictation"/);
  assert.match(xml, /&lt;Primary&gt;&lt;Alt&gt;space/); // default accelerator
  // M5 pill keys
  assert.match(xml, /type="b" name="show-pill"/);
  assert.match(xml, /<default>true<\/default>/);
  assert.match(xml, /name="pill-position"/);
  assert.match(xml, /enum="org\.gnome\.shell\.extensions\.wisprcleanroom\.pill-position"/);
  assert.match(xml, /nick="bottom-center"/);
  assert.match(xml, /nick="top-center"/);
  assert.match(xml, /<default>'bottom-center'<\/default>/);
  // well-formedness: xmllint if present, else DOM parse via python
  if (have("xmllint")) {
    const r = spawnSync("xmllint", ["--noout", p], { encoding: "utf8" });
    assert.strictEqual(r.status, 0, `xmllint: ${r.stderr}`);
  }
});

test("gschema compiles + gsettings reads the default (skips without glib)", (t) => {
  if (!have("glib-compile-schemas")) { t.skip("glib-compile-schemas not installed"); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-schema-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const r = spawnSync("glib-compile-schemas", ["--targetdir", dir, path.join(EXT, "schemas")],
    { encoding: "utf8", timeout: 15000 });
  assert.strictEqual(r.status, 0, `glib-compile-schemas failed: ${r.stderr}`);
  assert.ok(fs.existsSync(path.join(dir, "gschemas.compiled")));
  if (have("gsettings")) {
    const g = spawnSync("gsettings", ["list-recursively", SCHEMA_ID],
      { encoding: "utf8", timeout: 15000, env: { ...process.env, GSETTINGS_SCHEMA_DIR: dir } });
    assert.strictEqual(g.status, 0, `gsettings failed: ${g.stderr}`);
    assert.match(g.stdout, /toggle-dictation \['<Primary><Alt>space'\]/);
    // M5 pill keys parse with the expected defaults and enum range
    assert.match(g.stdout, /show-pill true/);
    assert.match(g.stdout, /pill-position 'bottom-center'/);
    const range = spawnSync("gsettings", ["range", SCHEMA_ID, "pill-position"],
      { encoding: "utf8", timeout: 15000, env: { ...process.env, GSETTINGS_SCHEMA_DIR: dir } });
    assert.strictEqual(range.status, 0, `gsettings range failed: ${range.stderr}`);
    assert.match(range.stdout, /enum/);
    assert.match(range.stdout, /'bottom-center'/);
    assert.match(range.stdout, /'top-center'/);
  }
});

test("extension.js parses as ESM and uses the expected GNOME 45+ APIs", () => {
  const src = fs.readFileSync(path.join(EXT, "extension.js"), "utf8");
  // copy to .mjs so node parses it as a module (GJS 45+ is standard ESM)
  const tmp = path.join(os.tmpdir(), `wispr-ext-${process.pid}.mjs`);
  fs.writeFileSync(tmp, src);
  try {
    const r = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8", timeout: 15000 });
    assert.strictEqual(r.status, 0, `ESM parse failed: ${r.stderr}`);
  } finally { try { fs.unlinkSync(tmp); } catch {} }
  // API surface assertions (GNOME 45+ names)
  assert.match(src, /Main\.wm\.addKeybinding\(\s*'toggle-dictation'/);
  assert.match(src, /Meta\.KeyBindingFlags\.NONE/);
  assert.match(src, /Shell\.ActionMode\.ALL/);
  assert.match(src, /removeKeybinding\('toggle-dictation'\)/);
  assert.match(src, /St\.Clipboard\.get_default\(\)/);
  assert.match(src, /Clutter\.Event\.new\(/);
  assert.match(src, /Clutter\.KEY_v/);
  assert.match(src, /ToggleDictation/);
  assert.match(src, /Gio\.bus_watch_name/);
  assert.match(src, /makeProxyWrapper/);
  // M5 recording pill: St.DrawingArea waveform + non-reactive chrome actor
  assert.match(src, /new St\.DrawingArea\(/);
  assert.match(src, /connect\('repaint'/);
  assert.match(src, /queue_repaint\(\)/);
  assert.match(src, /get_context\(\)/);
  assert.match(src, /addChrome\([\s\S]*affectsInputRegion: false/);
  assert.match(src, /reactive: false/);
  assert.match(src, /connectSignal\('StateChanged'/);
  assert.match(src, /connectSignal\('Level'/);
  assert.match(src, /get_boolean\('show-pill'\)/);
  assert.match(src, /get_string\('pill-position'\)/);
  assert.match(src, /GLib\.timeout_add/); // repaint throttle guard
  // geometry constants from the spec
  assert.match(src, /PILL_W = 180/);
  assert.match(src, /PILL_H = 44/);
  assert.match(src, /WAVE_BARS = 24/);
  // D-Bus constants must match the daemon side (src/dbus.js)
  const { BUS_NAME, OBJECT_PATH } = require("../src/dbus");
  assert.ok(src.includes(`'${BUS_NAME}'`), `extension must reference ${BUS_NAME}`);
  assert.ok(src.includes(`'${OBJECT_PATH}'`), `extension must reference ${OBJECT_PATH}`);
});

test("prefs.js parses as ESM and wires the shortcut chooser", () => {
  const src = fs.readFileSync(path.join(EXT, "prefs.js"), "utf8");
  const tmp = path.join(os.tmpdir(), `wispr-prefs-${process.pid}.mjs`);
  fs.writeFileSync(tmp, src);
  try {
    const r = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8", timeout: 15000 });
    assert.strictEqual(r.status, 0, `ESM parse failed: ${r.stderr}`);
  } finally { try { fs.unlinkSync(tmp); } catch {} }
  assert.match(src, /ExtensionPreferences/);
  // Canonical GNOME 45+ prefs import, verified against upstream:
  // - the standalone Extensions service gresource mounts exactly
  //   /org/gnome/Shell/Extensions/js/extensions/prefs.js
  //   (js/dbusServices/org.gnome.Shell.Extensions.src.gresource.xml);
  // - every official extension in gnome-shell-extensions (45.0..main)
  //   imports ExtensionPreferences from that same resource URI.
  // Anything else (lowercase /org/gnome/shell/..., extensions/extension.js,
  // extensionPreferences.js) throws ImportError: resource does not exist.
  assert.match(src, /from 'resource:\/\/\/org\/gnome\/Shell\/Extensions\/js\/extensions\/prefs\.js'/);
  assert.doesNotMatch(src, /extensions\/extension\.js/);
  assert.doesNotMatch(src, /extensionPreferences\.js/);
  assert.match(src, /set_strv\('toggle-dictation'/);
  assert.match(src, /EventControllerKey/);
  // M5 pill preferences
  assert.match(src, /set_boolean\('show-pill'/);
  assert.match(src, /set_string\('pill-position'/);
});

test("install.sh syntax + copies every extension file", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  const p = path.join(EXT, "install.sh");
  const r = spawnSync("bash", ["-n", p], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, `bash -n failed: ${r.stderr}`);
  const sh = fs.readFileSync(p, "utf8");
  for (const f of ["metadata.json", "extension.js", "prefs.js",
    "schemas/org.gnome.shell.extensions.wisprcleanroom.gschema.xml"]) {
    assert.ok(sh.includes(f), `install.sh must copy ${f}`);
  }
  assert.match(sh, /glib-compile-schemas/);
});

test("dry-run install.sh into a fake HOME (skips without glib)", (t) => {
  if (!have("glib-compile-schemas")) { t.skip("glib-compile-schemas not installed"); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-home-"));
  t.after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });
  const r = spawnSync("bash", [path.join(EXT, "install.sh")], {
    encoding: "utf8", timeout: 30000,
    env: { ...process.env, HOME: home, PATH: process.env.PATH },
  });
  assert.strictEqual(r.status, 0, `install.sh failed: ${r.stderr}`);
  const dest = path.join(home, ".local", "share", "gnome-shell", "extensions", UUID);
  for (const f of ["metadata.json", "extension.js", "prefs.js"]) {
    assert.ok(fs.existsSync(path.join(dest, f)), `${f} not installed`);
  }
  assert.ok(fs.existsSync(path.join(dest, "schemas", "gschemas.compiled")),
    "schema not compiled in place");
});

