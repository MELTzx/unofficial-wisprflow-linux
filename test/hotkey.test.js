"use strict";
/** Unit tests: hotkey parser + matcher (node:test, no I/O). */
const { test } = require("node:test");
const assert = require("node:assert");
const { parseHotkey, hotkeyMatches, modsMatch, hotkeyLabel, MOD_ALIASES, NAMED_KEYS } = require("../src/hotkey");

test("parseHotkey basics", () => {
  const p = parseHotkey("ctrl+alt+space");
  assert.deepStrictEqual([...p.mods].sort(), ["alt", "ctrl"]);
  assert.strictEqual(p.key, "space");
  assert.strictEqual(p.canonical, "ctrl+alt+space");
});

test("parseHotkey case + separator insensitivity", () => {
  for (const s of ["Ctrl+Alt+Space", "CTRL_ALT_SPACE", "ctrl-alt-space"]) {
    assert.strictEqual(parseHotkey(s).canonical, "ctrl+alt+space");
  }
});

test("mod = ctrl+alt expansion", () => {
  const p = parseHotkey("mod+d");
  assert.deepStrictEqual([...p.mods].sort(), ["alt", "ctrl"]);
  assert.strictEqual(p.key, "d");
});

test("aliases: control/option/win/meta", () => {
  assert.deepStrictEqual([...parseHotkey("control+option+a").mods].sort(), ["alt", "ctrl"]);
  assert.deepStrictEqual([...parseHotkey("win+shift+x").mods].sort(), ["shift", "super"]);
  assert.deepStrictEqual([...parseHotkey("meta+q").mods], ["super"]);
});

test("named keys: f-keys, arrows, punctuation", () => {
  assert.strictEqual(parseHotkey("ctrl+f9").key, "f9");
  assert.strictEqual(parseHotkey("ctrl+shift+up").key, "up");
  assert.strictEqual(parseHotkey("alt+comma").key, "comma");
  assert.strictEqual(parseHotkey("f12").key, "f12");
  assert.strictEqual(parseHotkey("ctrl+pgup").key, "page_up");
});

test("single letters and digits are keys", () => {
  assert.strictEqual(parseHotkey("ctrl+shift+d").key, "d");
  assert.strictEqual(parseHotkey("mod+5").key, "5");
});

test("garbage throws with useful message", () => {
  for (const bad of ["", "   ", "ctrl+", "ctrl+banana", "ctrl+alt+bogus_key_xyz", "a+b+c",
    "+++", "ctrl+alt+shift+super+q+q"]) {
    assert.throws(() => parseHotkey(bad), Error, `expected throw for ${JSON.stringify(bad)}`);
  }
});

test("multiple non-modifier keys throws", () => {
  assert.throws(() => parseHotkey("a+b"), /multiple non-modifier/);
});

test("bare key allowed (no modifiers)", () => {
  const p = parseHotkey("F9");
  assert.strictEqual(p.key, "f9");
  assert.strictEqual(p.mods.size, 0);
});

test("modsMatch is exact (no extras)", () => {
  const exp = parseHotkey("ctrl+alt+space").mods;
  const mk = (...a) => new Set(a);
  assert.ok(modsMatch(exp, mk("ctrl", "alt")));
  assert.ok(!modsMatch(exp, mk("ctrl", "alt", "shift")));
  assert.ok(!modsMatch(exp, mk("ctrl")));
  assert.ok(!modsMatch(exp, mk()));
});

test("hotkeyMatches end-to-end", () => {
  const p = parseHotkey("mod+space");
  assert.ok(hotkeyMatches(p, new Set(["ctrl", "alt"]), "space"));
  assert.ok(!hotkeyMatches(p, new Set(["ctrl"]), "space"));
  assert.ok(!hotkeyMatches(p, new Set(["ctrl", "alt"]), "enter"));
  // numlock/capslock NOT in the parsed model — daemon-side grab covers them
});

test("hotkeyLabel pretty", () => {
  assert.strictEqual(hotkeyLabel(parseHotkey("ctrl+alt+space")), "Ctrl+Alt+Space");
  assert.strictEqual(hotkeyLabel(parseHotkey("mod+d")), "Ctrl+Alt+D");
  assert.strictEqual(hotkeyLabel(parseHotkey("f9")), "F9");
  assert.strictEqual(hotkeyLabel(parseHotkey("ctrl+shift+up")), "Ctrl+Shift+Up");
});

test("lookup tables consistent", () => {
  // canonical names with "_" can't be re-parsed (underscore is a separator);
  // assert instead that every canonical name is reachable via a separator-free
  // alias, and that separator-free aliases round-trip through canonicalize.
  const seen = new Set();
  for (const alias of Object.keys(NAMED_KEYS)) {
    if (alias.includes("_")) continue; // canonical-only or separator-containing
    const p = parseHotkey(`ctrl+${alias}`);
    const canon = NAMED_KEYS[p.key];
    assert.ok(canon, `round trip failed for ${alias}`);
    seen.add(canon);
  }
  for (const canon of new Set(Object.values(NAMED_KEYS))) {
    assert.ok(seen.has(canon), `canonical ${canon} unreachable without underscore`);
  }
});
