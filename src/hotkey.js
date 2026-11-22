"use strict";
/**
 * Hotkey string parsing + matching, no I/O.
 *
 * Grammar (case-insensitive, separators: '+', '-', '_'):
 *   MODIFIER* KEY
 *   MODIFIER := ctrl | shift | alt | super | meta | mod
 *   KEY      := single letter/digit | named key (space, enter, return, tab,
 *               escape, f1..f12, arrows, comma, period, semicolon, ...)
 *   "mod"    := Ctrl+Alt (GNOME-friendly: avoids most desktop hotkey grabs)
 *
 * Examples: "ctrl+alt+space", "mod+space", "ctrl+shift+d", "F9"
 */
const MOD_ALIASES = {
  ctrl: "ctrl", control: "ctrl", control_l: "ctrl", control_r: "ctrl",
  shift: "shift", shift_l: "shift", shift_r: "shift",
  alt: "alt", alt_l: "alt", alt_r: "alt", option: "alt",
  super: "super", meta: "super", super_l: "super", super_r: "super", win: "super",
  mod: "mod",
};

// Keysym names recognized for the main key (subset — X11 keysym naming).
const NAMED_KEYS = {
  space: "space", enter: "enter", return: "enter", tab: "tab",
  escape: "escape", esc: "escape", backspace: "backspace", delete: "delete",
  insert: "insert", home: "home", end: "end", pageup: "page_up", page_up: "page_up",
  pagedown: "page_down", page_down: "page_down", pgup: "page_up", pgdn: "page_down",
  up: "up", down: "down", left: "left", right: "right",
  comma: "comma", period: "period", dot: "period", semicolon: "semicolon",
  slash: "slash", backslash: "backslash", apostrophe: "apostrophe",
  grave: "grave", minus: "minus", equal: "equal",
  bracketleft: "bracket_left", bracket_left: "bracket_left",
  bracketright: "bracket_right", bracket_right: "bracket_right",
  capslock: "caps_lock", caps_lock: "caps_lock",
  numlock: "num_lock", num_lock: "num_lock",
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`f${i}`] = `f${i}`;

/**
 * Parse "Ctrl+Alt+Space" -> { mods: Set('ctrl','alt'), key: 'space',
 * modsChord: Set('ctrl','alt'), mod: bool, canonical: "ctrl+alt+space" }
 * 'mod' expands to ctrl+alt in modsChord (the actual physical modifiers).
 * Throws Error with a helpful message on garbage.
 */
function parseHotkey(str) {
  if (typeof str !== "string") throw new Error("hotkey must be a string");
  const raw = str.trim().toLowerCase();
  if (!raw) throw new Error("empty hotkey");
  const parts = raw.split(/[+_-]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error(`empty hotkey: ${JSON.stringify(str)}`);
  const mods = new Set();
  let key = null;
  for (const p of parts) {
    if (MOD_ALIASES[p]) {
      const m = MOD_ALIASES[p];
      if (m === "mod") { mods.add("ctrl"); mods.add("alt"); }
      else mods.add(m);
    } else if (key === null) {
      if (p.length === 1 && /[a-z0-9]/i.test(p)) key = p;
      else if (NAMED_KEYS[p]) key = NAMED_KEYS[p];
      else throw new Error(`unknown key in hotkey ${JSON.stringify(str)}: ${JSON.stringify(p)}`);
    } else {
      throw new Error(`multiple non-modifier keys in hotkey ${JSON.stringify(str)}`);
    }
  }
  if (!key) throw new Error(`no main key in hotkey ${JSON.stringify(str)} (all modifiers)`);
  if (mods.size === 0) {
    // bare key allowed but warned against at config layer, not here
  }
  return { mods, key, canonical: [...mods, key].join("+") };
}

/** True when mods Set equals expected exactly (no extra, none missing). */
function modsMatch(expected, actual) {
  if (expected.size !== actual.size) return false;
  for (const m of expected) if (!actual.has(m)) return false;
  return true;
}

/** Does a physical (mods, key) event match this parsed hotkey? */
function hotkeyMatches(parsed, mods, key) {
  return parsed.key === key && modsMatch(parsed.mods, mods);
}

/** Pretty printer for status lines. */
function hotkeyLabel(parsed) {
  const pretty = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", super: "Super" };
  const mods = [...parsed.mods].map((m) => pretty[m] ?? m);
  const key = parsed.key.length === 1
    ? parsed.key.toUpperCase()
    : parsed.key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return mods.length ? mods.join("+") + "+" + key : key;
}

module.exports = { parseHotkey, hotkeyMatches, modsMatch, hotkeyLabel, MOD_ALIASES, NAMED_KEYS };
