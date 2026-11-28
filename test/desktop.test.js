"use strict";
/**
 * Tests: desktop integration — scripts/install-desktop.sh, scripts/wispr-app.sh,
 * assets/icon.svg. Build-server sanity only (no desktop/systemd user session
 * here): systemctl/gnome-extensions are stubbed via PATH, installs run against
 * a fake HOME + XDG dirs (same dry-run pattern as test/extension.test.js).
 * Live GNOME search + real systemd --user behaviour are verify-on-box.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const INSTALL = path.join(ROOT, "scripts", "install-desktop.sh");
const APP = path.join(ROOT, "scripts", "wispr-app.sh");
const ICON = path.join(ROOT, "assets", "icon.svg");
const UNIT_SRC = path.join(ROOT, "wispr-cleanroom.service");

function have(bin) {
  return spawnSync("which", [bin], { encoding: "utf8" }).status === 0;
}

// ---------- helpers ----------

/** minimal [Desktop Entry] parser (comments + sections aware) */
function parseDesktopEntry(file) {
  const out = {};
  let section = null;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^\[(.+)\]$/);
    if (m) { section = m[1]; continue; }
    if (section === "Desktop Entry") {
      const i = line.indexOf("=");
      if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return out;
}

/** stub bin dir: systemctl/gnome-extensions record argv and behave per env vars */
function mkStubBin() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-stubbin-"));
  fs.writeFileSync(path.join(bin, "systemctl"), [
    "#!/usr/bin/env bash",
    'echo "$*" >> "${STUB_LOG:?}"',
    'if [[ "${STUB_MODE:-}" == "broken" ]]; then exit 99; fi',
    'if [[ "$*" == *is-active* ]]; then',
    '  [[ "$(cat "${STUB_STATE:?}" 2>/dev/null)" == "active" ]] && exit 0 || exit 3',
    "fi",
    'if [[ "$*" == *" start "* ]]; then echo active > "${STUB_STATE:?}"; fi',
    "exit 0",
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(bin, "gnome-extensions"), [
    "#!/usr/bin/env bash",
    'echo "$*" >> "${STUB_LOG:?}"',
    'if [[ "$1 $2" == "show wispr-cleanroom@bravix" ]]; then',
    '  printf "wispr-cleanroom@bravix\\n  Name: Wispr Cleanroom\\n  State: %s\\n" "${STUB_EXT_STATE:-DISABLED}"',
    "  exit 0",
    "fi",
    "exit 1",
    "",
  ].join("\n"));
  fs.chmodSync(path.join(bin, "systemctl"), 0o755);
  fs.chmodSync(path.join(bin, "gnome-extensions"), 0o755);
  return bin;
}

/** minimal coreutils dir WITHOUT systemctl — proves the no-systemd fallback */
function mkCoreBin() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-corebin-"));
  for (const t of ["bash", "nohup", "dirname", "date", "grep", "mkdir", "cat", "which", "sleep", "kill"]) {
    const p = spawnSync("which", [t], { encoding: "utf8" }).stdout.trim();
    if (p) { try { fs.symlinkSync(p, path.join(bin, t)); } catch {} }
  }
  return bin;
}

/** fake HOME + XDG env for an install/launch run */
function mkEnv(binDir, home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    PATH: `${binDir}:${process.env.PATH}`,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_SESSION_TYPE: "x11",
    ...extra,
  };
}

function run(script, args, env, timeout = 30000) {
  return spawnSync("bash", [script, ...args], { encoding: "utf8", timeout, env });
}

// ---------- syntax ----------

test("install-desktop.sh and wispr-app.sh pass bash -n (skips without bash)", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  for (const p of [INSTALL, APP]) {
    const r = spawnSync("bash", ["-n", p], { encoding: "utf8" });
    assert.strictEqual(r.status, 0, `${p}: bash -n failed: ${r.stderr}`);
  }
});

// ---------- icon ----------

test("assets/icon.svg is a sane standalone SVG mic glyph", () => {
  const svg = fs.readFileSync(ICON, "utf8");
  assert.match(svg, /<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, "needs svg namespace");
  assert.match(svg, /viewBox="0 0 128 128"/, "needs a square viewBox");
  assert.match(svg, /<(rect|path|circle)/, "needs at least one shape");
  assert.match(svg, /<title>/, "needs a <title> for accessibility");
  // full XML well-formedness via xmllint or python when available
  if (have("xmllint")) {
    const r = spawnSync("xmllint", ["--noout", ICON], { encoding: "utf8" });
    assert.strictEqual(r.status, 0, `xmllint: ${r.stderr}`);
  } else if (have("python3")) {
    const r = spawnSync("python3", ["-c", "import xml.etree.ElementTree,sys; xml.etree.ElementTree.parse(sys.argv[1])", ICON],
      { encoding: "utf8" });
    assert.strictEqual(r.status, 0, `python XML parse: ${r.stderr}`);
  }
});

// ---------- installer dry-run into a fake HOME ----------

test("install-desktop.sh renders the unit with absolute repo paths + enables it", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-dhome-"));
  const stubBin = mkStubBin();
  const stubLog = path.join(home, "stub.log");
  const stubState = path.join(home, "stub.state");
  fs.writeFileSync(stubState, "inactive\n");
  t.after(() => { try { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(stubBin, { recursive: true, force: true }); } catch {} });

  const env = mkEnv(stubBin, home, { STUB_LOG: stubLog, STUB_STATE: stubState });
  const r = run(INSTALL, [], env);
  assert.strictEqual(r.status, 0, `install-desktop.sh failed: ${r.stderr}`);

  // unit installed with this checkout's absolute paths, no placeholder left
  const unit = fs.readFileSync(path.join(home, ".config/systemd/user/wispr-cleanroom.service"), "utf8");
  assert.ok(unit.includes(`WorkingDirectory=${ROOT}`), "WorkingDirectory must be the repo abs path");
  const nodeBin = spawnSync("which", ["node"], { encoding: "utf8" }).stdout.trim();
  assert.ok(unit.includes(`ExecStart=${nodeBin} "${ROOT}"/src/cli.js daemon`), "ExecStart must be absolute node + repo cli.js");
  assert.ok(!unit.includes("%h"), "no %h placeholder may remain in the installed unit");

  // systemctl was driven through the user manager
  const log = fs.readFileSync(stubLog, "utf8");
  assert.ok(log.includes("--user daemon-reload"), "must daemon-reload the user manager");
  assert.ok(log.includes("--user enable wispr-cleanroom.service"), "must enable the unit");

  // icon installed verbatim under the hicolor name the .desktop references
  const iconDst = path.join(home, ".local/share/icons/hicolor/scalable/apps/wispr-cleanroom.svg");
  assert.ok(fs.existsSync(iconDst), "icon not installed");
  assert.strictEqual(fs.readFileSync(iconDst, "utf8"), fs.readFileSync(ICON, "utf8"), "icon must be a verbatim copy");

  // .desktop well-formed: required keys, Exec -> existing executable script, Icon name set
  const deskPath = path.join(home, ".local/share/applications/wispr-cleanroom.desktop");
  assert.ok(fs.existsSync(deskPath), ".desktop not installed");
  const d = parseDesktopEntry(deskPath);
  assert.strictEqual(d.Type, "Application");
  assert.strictEqual(d.Name, "Unofficial Wispr Flow");
  assert.strictEqual(d.Comment, "Voice dictation (unofficial Wispr Flow client)");
  assert.strictEqual(d.Icon, "wispr-cleanroom", "Icon must be an icon-name, not a path");
  assert.strictEqual(d.Terminal, "false");
  // audit EXT-02: Exec now quotes the repo path (valid for paths with spaces)
  assert.strictEqual(d.Exec, `"${ROOT}"/scripts/wispr-app.sh`, "Exec must be the repo launcher");
  assert.ok(fs.existsSync(d.Exec.replace(/"/g, "")), "Exec target must exist");
  fs.accessSync(d.Exec.replace(/"/g, ""), fs.constants.X_OK);
  for (const kw of ["wisprflow", "wispr", "dictation", "voice", "speech", "text"]) {
    assert.ok((d.Keywords || "").split(";").includes(kw), `Keywords must include ${kw}`);
  }
  for (const cat of ["Utility", "Accessibility"]) {
    assert.ok((d.Categories || "").split(";").includes(cat), `Categories must include ${cat}`);
  }
  assert.ok(d.StartupWMClass, "StartupWMClass must be set (X11 grab owner)");
  assert.strictEqual(d.StartupWMClass, "x11helper");

  // source unit untouched (rendering happens on the copy only)
  assert.ok(fs.readFileSync(UNIT_SRC, "utf8").includes("%h"), "repo unit template must keep its %h placeholder");
});

test("install-desktop.sh is idempotent and --now passes --now to enable", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-ihome-"));
  const stubBin = mkStubBin();
  const stubLog = path.join(home, "stub.log");
  const stubState = path.join(home, "stub.state");
  fs.writeFileSync(stubState, "inactive\n");
  t.after(() => { try { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(stubBin, { recursive: true, force: true }); } catch {} });

  const env = mkEnv(stubBin, home, { STUB_LOG: stubLog, STUB_STATE: stubState });
  for (let i = 0; i < 2; i++) {
    const r = run(INSTALL, [], env);
    assert.strictEqual(r.status, 0, `run ${i + 1} failed: ${r.stderr}`);
  }
  const r3 = run(INSTALL, ["--now"], env);
  assert.strictEqual(r3.status, 0, `--now run failed: ${r3.stderr}`);
  const log = fs.readFileSync(stubLog, "utf8");
  assert.ok(log.includes("--user enable --now wispr-cleanroom.service"), "--now must enable --now");
});

// ---------- launcher ----------

test("wispr-app.sh: active service -> 'already running', no start attempt", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-lhome-"));
  const stubBin = mkStubBin();
  const stubLog = path.join(home, "stub.log");
  const stubState = path.join(home, "stub.state");
  fs.writeFileSync(stubState, "active\n"); // service already up
  t.after(() => { try { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(stubBin, { recursive: true, force: true }); } catch {} });

  const r = run(APP, [], mkEnv(stubBin, home, { STUB_LOG: stubLog, STUB_STATE: stubState }));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /already running/);
  const log = fs.readFileSync(stubLog, "utf8");
  assert.ok(!log.includes("start "), "must not start an already-active service");
});

test("wispr-app.sh: idle service -> systemctl --user start + started notice", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-shome-"));
  const stubBin = mkStubBin();
  const stubLog = path.join(home, "stub.log");
  const stubState = path.join(home, "stub.state");
  fs.writeFileSync(stubState, "inactive\n");
  t.after(() => { try { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(stubBin, { recursive: true, force: true }); } catch {} });

  const r = run(APP, [], mkEnv(stubBin, home, { STUB_LOG: stubLog, STUB_STATE: stubState }));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /started — press the hotkey to dictate/);
  const log = fs.readFileSync(stubLog, "utf8");
  assert.ok(log.includes("--user start wispr-cleanroom"), "must start via systemctl --user");
});

test("wispr-app.sh: Wayland + extension disabled -> enable hint; enabled -> no hint", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-whome-"));
  const stubBin = mkStubBin();
  const stubLog = path.join(home, "stub.log");
  const stubState = path.join(home, "stub.state");
  fs.writeFileSync(stubState, "inactive\n");
  t.after(() => { try { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(stubBin, { recursive: true, force: true }); } catch {} });

  const base = mkEnv(stubBin, home, { STUB_LOG: stubLog, STUB_STATE: stubState });
  const wayland = { ...base, XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" };

  // DISABLED (the tricky case: 'DISABLED' contains the substring 'ENABLED')
  const rOff = run(APP, [], { ...wayland, STUB_EXT_STATE: "DISABLED" });
  assert.strictEqual(rOff.status, 0, rOff.stderr);
  assert.match(rOff.stdout, /gnome-extensions enable wispr-cleanroom@bravix/, "must hint the enable command");

  // ENABLED -> no hint
  const rOn = run(APP, [], { ...wayland, STUB_EXT_STATE: "ENABLED" });
  assert.strictEqual(rOn.status, 0, rOn.stderr);
  assert.doesNotMatch(rOn.stdout, /gnome-extensions enable/);
});

test("wispr-app.sh: systemctl broken -> nohup fallback daemon with log", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-fhome-"));
  const stubBin = mkStubBin();
  const stubLog = path.join(home, "stub.log");
  const stubState = path.join(home, "stub.state");
  fs.writeFileSync(stubState, "inactive\n");
  const nodeStub = path.join(home, "node-stub");
  const nodePids = path.join(home, "node.pids");
  fs.writeFileSync(nodeStub, [
    "#!/usr/bin/env bash",
    'echo "node-stub argv: $*"',
    'echo "$$" >> "${STUB_NODE_PIDS:?}"',
    "sleep 60",
    "",
  ].join("\n"));
  fs.chmodSync(nodeStub, 0o755);
  t.after(() => {
    try {
      for (const pid of (fs.readFileSync(nodePids, "utf8").match(/\d+/g) || [])) {
        try { process.kill(Number(pid), "SIGKILL"); } catch {}
      }
    } catch {}
    try { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(stubBin, { recursive: true, force: true }); } catch {}
  });

  const r = run(APP, [], mkEnv(stubBin, home, {
    STUB_LOG: stubLog, STUB_STATE: stubState,
    STUB_MODE: "broken", NODE_BIN: nodeStub, STUB_NODE_PIDS: nodePids,
  }));
  assert.strictEqual(r.status, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
  assert.match(r.stdout, /started — press the hotkey to dictate/);
  assert.match(r.stdout, /nohup fallback/);
  const logFile = path.join(home, ".cache/wispr-cleanroom/daemon.log");
  assert.ok(fs.existsSync(logFile), "fallback must log to ~/.cache/wispr-cleanroom/daemon.log");
  const log = fs.readFileSync(logFile, "utf8");
  assert.match(log, /launched by wispr-app\.sh \(nohup fallback\)/);
  assert.match(log, new RegExp(`node-stub argv: .*${path.join(ROOT, "src/cli.js").replace(/\//g, "\\/")} daemon`));
});

test("wispr-app.sh: no systemctl on PATH at all -> nohup fallback", (t) => {
  if (!have("bash")) { t.skip("bash not available"); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-nhome-"));
  const coreBin = mkCoreBin(); // real coreutils, deliberately NO systemctl
  const nodeStub = path.join(home, "node-stub");
  const nodePids = path.join(home, "node.pids");
  fs.writeFileSync(nodeStub, [
    "#!/usr/bin/env bash",
    'echo "node-stub argv: $*"',
    'echo "$$" >> "${STUB_NODE_PIDS:?}"',
    "sleep 60",
    "",
  ].join("\n"));
  fs.chmodSync(nodeStub, 0o755);
  t.after(() => {
    try {
      for (const pid of (fs.readFileSync(nodePids, "utf8").match(/\d+/g) || [])) {
        try { process.kill(Number(pid), "SIGKILL"); } catch {}
      }
    } catch {}
    try { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(coreBin, { recursive: true, force: true }); } catch {}
  });

  const env = {
    ...process.env,
    HOME: home,
    PATH: coreBin, // no systemctl anywhere
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_SESSION_TYPE: "x11",
    NODE_BIN: nodeStub,
    STUB_NODE_PIDS: nodePids,
  };
  const r = run(APP, [], env);
  assert.strictEqual(r.status, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
  assert.match(r.stdout, /started — press the hotkey to dictate/);
  assert.ok(fs.existsSync(path.join(home, ".cache/wispr-cleanroom/daemon.log")), "fallback log missing");
});
