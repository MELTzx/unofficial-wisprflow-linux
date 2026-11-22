"use strict";
/**
 * Audio source abstraction for the daemon.
 *
 * Sources:
 *   arecord  - ALSA capture via `arecord` (s16le / 16 kHz / mono, raw)
 *   file     - read a WAV/PCM file, emit chunks (deterministic, for tests)
 *
 * Both produce 500 ms flushes (16 kB) of raw s16le 16k mono PCM, matching
 * the wiring proven live in cli.js `mic`.
 *
 * Events (EventEmitter):
 *   "chunk"  (Buffer)  - one 500ms audio chunk
 *   "end"    ()         - source exhausted (file source only)
 *   "error"  (Error)    - fatal; see .actionable for install hints
 */
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const EventEmitter = require("events");
const { BYTES_PER_MS } = require("./client");

const FLUSH_MS = 500;
const FLUSH_BYTES = BYTES_PER_MS * FLUSH_MS; // 16000

/** Chunker: feed arbitrary-size buffers, get 500ms-aligned chunks out. */
class Chunker extends EventEmitter {
  constructor(flushMs = FLUSH_MS) {
    super();
    this.flushBytes = BYTES_PER_MS * flushMs;
    this._pending = Buffer.alloc(0);
    this._closed = false;
    this.pendingBytes = 0; // leftover after close
  }
  push(buf) {
    if (this._closed || !buf || buf.length === 0) return;
    this._pending = Buffer.concat([this._pending, buf]);
    while (this._pending.length >= this.flushBytes) {
      const chunk = this._pending.subarray(0, this.flushBytes);
      this._pending = this._pending.subarray(this.flushBytes);
      this.emit("chunk", chunk);
    }
  }
  /** flush remaining partial chunk; no more pushes afterwards */
  close() {
    if (this._closed) return null;
    this._closed = true;
    this.pendingBytes = this._pending.length;
    if (this._pending.length) {
      const rest = this._pending;
      this._pending = Buffer.alloc(0);
      this.emit("chunk", rest);
    }
    this.emit("end");
    return this.pendingBytes;
  }
  get pending() { return this._pending; }
}

function arecordAvailable(bin = "arecord") {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 });
  return !r.error;
}

function missingArecordError(bin = "arecord") {
  const e = new Error(
    `arecord not found (${bin}) — install ALSA utilities:\n` +
    `  Ubuntu/Debian:  sudo apt install alsa-utils\n` +
    `  Fedora:         sudo dnf install alsa-utils\n` +
    `  Arch:           sudo pacman -S alsa-utils`);
  e.code = "ENO_ARECORD";
  e.actionable = "sudo apt install alsa-utils";
  return e;
}

/** Check audio source preconditions; throws (with hints) if unusable. */
function assertSourceUsable(source = "auto") {
  if (source === "auto" || source.startsWith("arecord")) {
    if (!arecordAvailable()) throw missingArecordError();
  }
  // file:/pw-cat sources validated at open time
}

/**
 * arecord-backed live source.
 * device: undefined -> default; "hw:1,0" etc. passed via -D.
 * opts.chunker: injectable for tests.
 */
class ArecordSource extends EventEmitter {
  constructor({ device, bin = "arecord", chunker } = {}) {
    super();
    this.kind = "arecord";
    this.chunker = chunker || new Chunker();
    this.proc = null;
    this.device = device;
    this.bin = bin;
    this.closed = false;
    this.chunker.on("chunk", (c) => this.emit("chunk", c));
    this.chunker.on("end", () => this.emit("end"));
  }
  start() {
    if (!arecordAvailable(this.bin)) {
      const e = missingArecordError(this.bin);
      this.emit("error", e); throw e;
    }
    const args = ["-f", "S16_LE", "-c", "1", "-r", "16000", "-t", "raw", "-q"];
    if (this.device) args.push("-D", this.device);
    this.proc = spawn(this.bin, args, { stdio: ["ignore", "pipe", "inherit"] });
    this.proc.stdout.on("data", (b) => this.chunker.push(b));
    this.proc.stderr.on("data", () => {}); // -q; arecord still chatter on exit
    this.proc.on("error", (e) => { if (!this.closed) this.emit("error", e); });
    this.proc.on("exit", (code, sig) => {
      if (this.closed) return;
      if (sig === "SIGINT" || sig === "SIGTERM" || code === 0) this.emit("end");
      else this.emit("error", new Error(`arecord exited (${sig || "code " + code}) — check mic device / permissions`));
    });
    return this;
  }
  /** stop capture; resolves after process exit; flushes partial chunk */
  stop() {
    return new Promise((res) => {
      if (this.closed) return res();
      this.closed = true;
      const done = () => { this.chunker.close(); res(); };
      if (!this.proc || this.proc.exitCode !== null) return setImmediate(done);
      this.proc.removeAllListeners("exit");
      this.proc.once("exit", done);
      try { this.proc.kill("SIGINT"); } catch { done(); }
      // arecord handles SIGINT cleanly: flushes its buffer, exits 0
      setTimeout(() => { try { this.proc.kill("SIGKILL"); } catch {} }, 3000).unref();
    });
  }
}

/**
 * File source for tests/offline: reads a raw PCM or WAV file, emits 500ms
 * chunks paced (or unpaced) — used by tests and by `daemon --source file:`.
 */
class FileSource extends EventEmitter {
  constructor(file, { realtime = false } = {}) {
    super();
    this.kind = "file";
    this.file = file;
    this.realtime = realtime;
    this.chunker = new Chunker();
    this.chunker.on("chunk", (c) => this.emit("chunk", c));
    this.chunker.on("end", () => this.emit("end"));
    this.chunker.arePaced = realtime;
  }
  start() {
    let buf;
    try { buf = fs.readFileSync(this.file); }
    catch (e) {
      const err = new Error(`audio file unreadable: ${this.file}: ${e.message}`);
      err.code = "ENO_AUDIO_FILE";
      this.emit("error", err); throw err;
    }
    const isWav = buf.length > 44 && buf.toString("ascii", 0, 4) === "RIFF";
    let pcm;
    if (isWav) {
      // reuse the strict 16k/16-bit WAV parser from client.js
      const { wavToChunks } = require("./client");
      const chunks = wavToChunks(buf, FLUSH_MS); // validates 16k/16bit
      // flatten back: we chunk at the same 500ms anyway
      pcm = Buffer.concat(chunks);
    } else {
      pcm = buf;
    }
    if (pcm.length === 0) {
      const err = new Error(`audio file empty: ${this.file}`);
      err.code = "EMPTY_AUDIO";
      this.emit("error", err); throw err;
    }
    setImmediate(() => {
      this.chunker.push(pcm);
      this.chunker.close();
    });
    return this;
  }
  stop() { this.chunker.close(); return Promise.resolve(); }
}

/**
 * Parse the config audio.source string -> { kind, device, path }.
 *   "auto" | "arecord" | "arecord:hw:1,0" | "file:/path/to.pcm"
 */
function parseAudioSource(s = "auto") {
  if (s === "auto") return { kind: "arecord", device: undefined };
  if (s === "arecord") return { kind: "arecord", device: undefined };
  if (s.startsWith("arecord:")) return { kind: "arecord", device: s.slice(8) };
  if (s.startsWith("file:")) return { kind: "file", path: s.slice(5) };
  return { kind: "unknown", raw: s };
}

/** Factory: build the right source for the config string. */
function openAudioSource(s = "auto", opts = {}) {
  const p = parseAudioSource(s);
  if (p.kind === "arecord") {
    assertSourceUsable("arecord");
    return new ArecordSource({ device: p.device, ...opts });
  }
  if (p.kind === "file") return new FileSource(p.path, opts);
  const e = new Error(
    `unknown audio source ${JSON.stringify(s)} — use "auto", "arecord[:device]" or "file:<path>"`);
  e.code = "BAD_AUDIO_SOURCE";
  throw e;
}

module.exports = {
  Chunker, ArecordSource, FileSource,
  arecordAvailable, missingArecordError, assertSourceUsable,
  parseAudioSource, openAudioSource,
  FLUSH_MS, FLUSH_BYTES,
};
