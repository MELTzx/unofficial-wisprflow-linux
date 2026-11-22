"use strict";
/** Unit tests: inject backend selector (pure function, no display needed). */
const { test } = require("node:test");
const assert = require("node:assert");
const { selectBackend } = require("../src/inject");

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
