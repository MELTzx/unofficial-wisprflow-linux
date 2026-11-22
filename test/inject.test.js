"use strict";
/** Unit tests: inject backend selector (pure function, no display needed). */
const { test } = require("node:test");
const assert = require("node:assert");
const { selectBackend, isWaylandSession } = require("../src/inject");

test("X11: DISPLAY set, no session type -> x11", () => {
  const r = selectBackend({ DISPLAY: ":0" }, {});
  assert.strictEqual(r.backend, "x11");
  assert.match(r.why, /X11 session/);
});

test("X11: XDG_SESSION_TYPE=x11 -> x11", () => {
  const r = selectBackend({ DISPLAY: ":0", XDG_SESSION_TYPE: "x11" }, {});
  assert.strictEqual(r.backend, "x11");
});

test("X11: XDG_SESSION_TYPE=xcb -> x11", () => {
  const r = selectBackend({ DISPLAY: ":0", XDG_SESSION_TYPE: "xcb" }, {});
  assert.strictEqual(r.backend, "x11");
});

test("Wayland: session type wins over DISPLAY (XWayland case)", () => {
  const r = selectBackend({ DISPLAY: ":0", XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" }, {});
  assert.strictEqual(r.backend, null); // probes empty -> failure WITH hint
  assert.match(r.why, /Wayland/);
});

test("Wayland + ydotool -> ydotool (preferred over wtype)", () => {
  const r = selectBackend({ XDG_SESSION_TYPE: "wayland" }, { ydotool: true, wtype: true });
  assert.strictEqual(r.backend, "ydotool");
});

test("Wayland + only wtype -> wtype", () => {
  const r = selectBackend({ XDG_SESSION_TYPE: "wayland" }, { wtype: true });
  assert.strictEqual(r.backend, "wtype");
});

test("Wayland + neither -> null with install hint", () => {
  const r = selectBackend({ XDG_SESSION_TYPE: "wayland" }, {});
  assert.strictEqual(r.backend, null);
  assert.match(r.hint, /ydotool/);
  assert.match(r.hint, /wtype/);
  assert.match(r.hint, /apt install/);
});

test("no display at all -> null with session hint", () => {
  const r = selectBackend({}, {});
  assert.strictEqual(r.backend, null);
  assert.match(r.hint, /desktop session|DISPLAY/);
});

test("no session type but WAYLAND_DISPLAY only -> wayland", () => {
  const r = selectBackend({ WAYLAND_DISPLAY: "wayland-0" }, { ydotool: true });
  assert.strictEqual(r.backend, "ydotool");
});

test("no session type, WAYLAND_DISPLAY AND DISPLAY -> x11 (XWayland client)", () => {
  const r = selectBackend({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }, {});
  assert.strictEqual(r.backend, "x11");
});

// ---------- isWaylandSession (daemon mode routing) ----------

test("isWaylandSession: XDG_SESSION_TYPE=wayland wins over DISPLAY (GNOME Wayland has XWayland)", () => {
  assert.strictEqual(isWaylandSession({ XDG_SESSION_TYPE: "wayland", DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }), true);
});

test("isWaylandSession: x11 session -> false", () => {
  assert.strictEqual(isWaylandSession({ XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }), false);
});

test("isWaylandSession: headless -> false (daemon must not route to Wayland mode)", () => {
  assert.strictEqual(isWaylandSession({}), false);
});

test("isWaylandSession: no type, WAYLAND_DISPLAY only -> true", () => {
  assert.strictEqual(isWaylandSession({ WAYLAND_DISPLAY: "wayland-0" }), true);
});

test("isWaylandSession: no type, WAYLAND_DISPLAY + DISPLAY -> false (XWayland client)", () => {
  assert.strictEqual(isWaylandSession({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }), false);
});

// ---------- ydotoold detection ----------

test("checkYdotoold: absent socket -> false; YDOTOOLD_SOCKET override honored", () => {
  const { checkYdotoold } = require("../src/inject")._test;
  const prev = process.env.YDOTOOLD_SOCKET;
  try {
    delete process.env.YDOTOOLD_SOCKET;
    assert.strictEqual(checkYdotoold(), false); // /run/.ydotool_socket absent on this host
    const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
    const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ydotool-")), "sock");
    fs.writeFileSync(fake, "");
    process.env.YDOTOOLD_SOCKET = fake;
    assert.strictEqual(checkYdotoold(), true);
  } finally {
    if (prev === undefined) delete process.env.YDOTOOLD_SOCKET; else process.env.YDOTOOLD_SOCKET = prev;
  }
});
