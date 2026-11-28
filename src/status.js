"use strict";
/**
 * Status reporting: console line + optional notify-send.
 * States: recording / transcribing / injected / error.
 * Suppressible via config.notify=false; console always prints.
 */
const { spawn } = require("child_process");

function notifySend(title, body) {
  return new Promise((res) => {
    try {
      const p = spawn("notify-send", ["-a", "wispr-cleanroom", "-t", "2000", title, body],
        { stdio: "ignore" });
      p.on("error", () => res(false));   // no notify-send: fine, console only
      p.on("exit", () => res(true));
      p.on("spawn", () => {});
    } catch { res(false); }
  });
}

function truncate(s, n = 60) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/**
 * Status factory. cfg: { notify: bool } from config.
 * sink: writable stream (defaults to process.stdout) — injectable for tests.
 */
function makeStatus(cfg = {}, { sink = process.stdout, notifier = notifySend } = {}) {
  const useNotify = cfg.notify !== false;
  const write = (s) => {
    if (sink && typeof sink.write === "function") sink.write(s + "\n");
  };
  return {
    recording(hotkeyLabel) {
      write(`● recording… (release ${hotkeyLabel} to transcribe)`);
      if (useNotify) notifier("Wispr Flow (unofficial)", "recording…");
    },
    transcribing() {
      write("… transcribing");
      if (useNotify) notifier("Wispr Flow (unofficial)", "transcribing…");
    },
    injected(n, text) {
      // audit D-2: transcript prefix is off by default — journals keep
      // only the char count unless the user opts in via config.log_transcript
      const prefix = cfg.log_transcript ? `: "${truncate(text)}"` : "";
      write(`✓ injected ${n} chars${prefix}`);
      if (useNotify) notifier("Wispr Flow (unofficial)", `injected ${n} chars`);
    },
    error(msg) {
      write(`✗ ${msg}`);
      if (useNotify) notifier("Wispr Flow (unofficial)", truncate(String(msg), 120));
    },
    info(msg) { write(msg); },
  };
}

module.exports = { makeStatus, notifySend, truncate };
