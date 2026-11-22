#!/usr/bin/env node
"use strict";
/**
 * CLI entry: subcommands
 *   login            - interactive device-code login
 *   whoami           - show cached token claims
 *   probe            - open TranscribeStream, send init+commit, report server behavior
 *   transcribe <file.wav> - push-to-talk proof: send WAV, print transcript
 *   mic              - live arecord capture, stream to cloud, print transcript
 *   selftest         - local wire tests (no network)
 */
const path = require("path");
const { spawnSync } = require("child_process");
const fs = require("fs");

const auth = require("./auth");
const client = require("./client");
const { loadRoot } = require("./proto");

async function main() {
  const cmd = process.argv[2] || "help";
  const log = (...a) => console.log(...a);

  if (cmd === "selftest") {
    const { runSelftest } = require("../test/wire.test");
    const ok = await runSelftest(log);
    process.exit(ok ? 0 : 1);
  }

  if (cmd === "daemon") {
    const { runDaemon } = require("./daemon");
    const sourceOverride = process.argv[3] === "--source" ? process.argv[4] : undefined;
    await runDaemon({ log, sourceOverride });
    return;
  }

  if (cmd === "login") { await auth.deviceLogin(log); return; }
  if (cmd === "whoami") {
    const t = auth.loadToken();
    if (!t) return log("no cached token; run `login`");
    log(JSON.stringify(auth.jwtClaims(t.access_token), null, 1));
    return;
  }
  if (cmd === "logout") { auth.clearToken(); return log("token cleared"); }

  if (cmd === "probe") {
    const t = await auth.ensureToken(log);
    const r = await client.probeHandshake(t.access_token, log);
    log("probe result:", JSON.stringify(r, null, 1));
    return;
  }

  if (cmd === "transcribe") {
    const file = process.argv[3];
    if (!file || !fs.existsSync(file)) return log("usage: transcribe <file.wav> (16 kHz 16-bit mono)");
    const t = await auth.ensureToken(log);
    const root = await loadRoot();
    const chunks = client.wavToChunks(fs.readFileSync(file));
    const sess = new client.TranscribeSession(root, t.access_token, { userId: t.user_id });
    // run() sends Init right before the first chunk (immediate: chunks are
    // pre-loaded). Do NOT also init here — server forbids reinitialization.
    let i = 0;
    const result = await sess.run(async () => i < chunks.length ? chunks[i++] : null);
    log("RESULT STATUS:", result?.status, "(1=FORMATTED,2=ERROR,3=RAW)");
    log("TRANSCRIPT:", result?.output?.plaintext ?? result?.output?.content ?? "(none)");
    sess.end();
    return;
  }

  if (cmd === "mic") {
    const are = spawnSync("arecord", ["--version"], { encoding: "utf8" });
    if (are.error) return log("arecord not found; install alsa-utils");
    log("recording from mic — speak, then Ctrl+C to finish (transcript prints after commit)");
    const t = await auth.ensureToken(log);
    const root = await loadRoot();
    const sess = new client.TranscribeSession(root, t.access_token, { userId: t.user_id });
    await sess.waitOpened();
    await sess.sendInit();
    const arecord = require("child_process").spawn("arecord", [
      "-f", "S16_LE", "-c", "1", "-r", "16000", "-t", "raw", "-q",
    ], { stdio: ["ignore", "pipe", "inherit"] });
    let pending = Buffer.alloc(0);
    let closed = false;
    arecord.stdout.on("data", (b) => {
      pending = Buffer.concat([pending, b]);
      while (pending.length >= client.BYTES_PER_MS * 500) { // flush every 500ms
        const chunk = pending.subarray(0, client.BYTES_PER_MS * 500);
        pending = pending.subarray(client.BYTES_PER_MS * 500);
        sess.sendAudio([chunk]).catch(() => {});
      }
    });
    const finish = async () => {
      if (closed) return; closed = true;
      try { arecord.kill("SIGINT"); } catch {}
      if (pending.length) await sess.sendAudio([pending]).catch(() => {});
      await sess.sendCommit().catch(() => {});
      await new Promise(r => setTimeout(r, 8000));
      const res = sess.finalResult;
      log("TRANSCRIPT:", res?.output?.plaintext ?? `(no final result; status ${sess._statusOnce?.code} ${sess._statusOnce?.details ?? ""})`);
      sess.end();
      process.exit(0);
    };
    process.on("SIGINT", finish);
    process.on("SIGTERM", finish);
    // auto-finish at 60s
    setTimeout(finish, 60000).unref();
    return;
  }

  log(`wispr-cleanroom — clean-room Wispr Flow cloud client
usage: node src/cli.js <command>
  login      device-code login (browser)
  whoami     show cached token claims
  probe      handshake probe against the live endpoint
  transcribe <file.wav>   transcribe a 16kHz wav
  mic        live mic dictation (arecord), Ctrl+C to commit
  daemon [--source file:<path.pcm>]  push-to-talk daemon (hotkey hold-to-record)
  selftest   local wire tests (no network)`);
}

main().catch((e) => { console.error("error:", e.message); process.exit(1); });
