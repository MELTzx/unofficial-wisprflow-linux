"use strict";
/** Unit tests: audio chunker + source parsing (node:test; tmp files, no mic). */
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  Chunker, LevelTap, FileSource, parseAudioSource, openAudioSource,
  arecordAvailable, missingArecordError, FLUSH_BYTES, FLUSH_MS,
  LEVEL_MS, LEVEL_BYTES, pcmPeak,
} = require("../src/audio");

const B = 16000; // FLUSH_BYTES

test("Chunker: sub-flush input buffers without emitting", () => {
  const c = new Chunker();
  const got = [];
  c.on("chunk", (b) => got.push(b));
  c.push(Buffer.alloc(100));
  c.push(Buffer.alloc(B - 200));
  assert.strictEqual(got.length, 0);
  c.push(Buffer.alloc(100)); // crosses the boundary
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].length, B);
});

test("Chunker: exact flush boundary", () => {
  const c = new Chunker();
  const got = [];
  c.on("chunk", (b) => got.push(b));
  c.push(Buffer.alloc(B));
  assert.strictEqual(got.length, 1);
  c.push(Buffer.alloc(B));
  assert.strictEqual(got.length, 2);
});

test("Chunker: one big buffer splits into aligned chunks", () => {
  const c = new Chunker();
  const got = [];
  c.on("chunk", (b) => got.push(b));
  c.push(Buffer.alloc(B * 3 + 1234));
  assert.strictEqual(got.length, 3);
  for (const g of got) assert.strictEqual(g.length, B);
  c.close();
  assert.strictEqual(got.length, 4);
  assert.strictEqual(got[3].length, 1234); // partial flushed at close
});

test("Chunker: close flushes remainder and ends; double-close safe", () => {
  const c = new Chunker();
  const got = [];
  let ended = 0;
  c.on("chunk", (b) => got.push(b));
  c.on("end", () => ended++);
  c.push(Buffer.alloc(B + 5));
  assert.strictEqual(got.length, 1);
  c.close();
  c.close(); // idempotent
  assert.strictEqual(got.length, 2);
  assert.strictEqual(got[1].length, 5);
  assert.strictEqual(ended, 1);
  c.push(Buffer.alloc(999)); // ignored after close
  assert.strictEqual(got.length, 2);
});

test("Chunker: custom flush size", () => {
  const c = new Chunker(100);
  const got = [];
  c.on("chunk", (b) => got.push(b));
  c.push(Buffer.alloc(3200)); // 100ms * 32
  assert.strictEqual(got.length, 1);
});

test("FLUSH constants match 500ms of s16le 16k mono", () => {
  assert.strictEqual(FLUSH_MS, 500);
  assert.strictEqual(FLUSH_BYTES, 32000 * 0.5); // 16000 bytes
  assert.strictEqual(B, 16000);
});

test("parseAudioSource grammar", () => {
  assert.deepStrictEqual(parseAudioSource("auto"), { kind: "arecord", device: undefined });
  assert.deepStrictEqual(parseAudioSource("arecord"), { kind: "arecord", device: undefined });
  assert.deepStrictEqual(parseAudioSource("arecord:hw:1,0"), { kind: "arecord", device: "hw:1,0" });
  assert.deepStrictEqual(parseAudioSource("file:/tmp/a.pcm"), { kind: "file", path: "/tmp/a.pcm" });
  assert.deepStrictEqual(parseAudioSource("realtime:file:/tmp/a.pcm"), { kind: "file", path: "/tmp/a.pcm", realtime: true });
  assert.strictEqual(parseAudioSource("pulse").kind, "unknown");
});

test("openAudioSource: unknown source throws actionable", () => {
  assert.throws(() => openAudioSource("bogus"), /unknown audio source/);
});

test("openAudioSource: file source emits 500ms chunks + end", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-aud-"));
  const f = path.join(dir, "a.pcm");
  fs.writeFileSync(f, Buffer.alloc(B * 2 + 777)); // 2 full + partial
  const src = openAudioSource(`file:${f}`);
  const got = [];
  const end = new Promise((r) => src.on("end", r));
  src.on("chunk", (b) => got.push(b));
  src.start();
  await end;
  assert.strictEqual(got.length, 3);
  assert.strictEqual(got[0].length, B);
  assert.strictEqual(got[2].length, 777);
});

test("FileSource: WAV input uses the strict 16k/16bit parser", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-aud-"));
  const f = path.join(dir, "a.wav");
  // hand-build a valid 16k mono s16 wav with 1 full chunk
  const data = Buffer.alloc(B);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);   // PCM
  h.writeUInt16LE(1, 22);   // mono
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(f, Buffer.concat([h, data]));

  const src = new FileSource(f);
  const got = [];
  const end = new Promise((r) => src.on("end", r));
  src.on("chunk", (b) => got.push(b));
  src.start();
  await end;
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].length, B);

  // wrong rate must fail loudly
  const h44 = Buffer.from(h);
  h44.writeUInt32LE(44100, 24);
  fs.writeFileSync(f, Buffer.concat([h44, data]));
  const bad = new FileSource(f);
  await assert.rejects(async () => bad.start(), /expected 16000 Hz/);
});

test("FileSource: missing file throws with code", async () => {
  const s = new FileSource("/nonexistent/nope.pcm");
  await assert.rejects(async () => s.start(), /unreadable/);
});

test("arecordAvailable + error hint", () => {
  // on this dev box arecord exists; either way the API contract holds
  assert.strictEqual(typeof arecordAvailable(), "boolean");
  const e = missingArecordError();
  assert.match(e.message, /apt install alsa-utils/);
  assert.strictEqual(e.code, "ENO_ARECORD");
});

test("openAudioSource: missing arecord surfaces actionable error", async () => {
  if (arecordAvailable()) return; // dev box has arecord; skip negative path
  assert.throws(() => openAudioSource("auto"), /apt install alsa-utils/);
});

// ---------- level tap (M5 recording pill) ----------

/** raw s16le buffer filled with a constant sample value */
function pcmConst(samples, value) {
  const b = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) b.writeInt16LE(value, i * 2);
  return b;
}

test("LEVEL constants: 50ms granularity of s16le 16k mono", () => {
  assert.strictEqual(LEVEL_MS, 50);
  assert.strictEqual(LEVEL_BYTES, 1600); // 50ms * 32 B/ms
});

test("pcmPeak: known PCM -> expected peaks", () => {
  assert.strictEqual(pcmPeak(Buffer.alloc(0)), 0);
  assert.strictEqual(pcmPeak(Buffer.from([0x00])), 0); // odd byte ignored
  assert.strictEqual(pcmPeak(pcmConst(800, 0)), 0); // silence
  assert.strictEqual(pcmPeak(pcmConst(800, 32767)), 32767 / 32768);
  assert.strictEqual(pcmPeak(pcmConst(800, -32768)), 1); // full scale negative
  assert.strictEqual(pcmPeak(pcmConst(800, 16384)), 0.5); // half scale
  // mixed: one loud sample among silence -> the max abs wins
  const mixed = pcmConst(800, 0);
  mixed.writeInt16LE(-24576, 400 * 2);
  assert.strictEqual(pcmPeak(mixed), 0.75);
  // stride subsampling still finds the loud sample here (i=400 stride 4)
  assert.strictEqual(pcmPeak(mixed, 4), 0.75);
});

test("LevelTap: one level per 50ms frame, right-aligned across pushes", () => {
  const t = new LevelTap();
  const got = [];
  t.on("level", (v) => got.push(v));
  t.push(pcmConst(400, 8192)); // 25ms — buffered, nothing yet
  assert.strictEqual(got.length, 0);
  t.push(pcmConst(400, 16384)); // crosses 50ms -> one event; frame = 400@8192 + 400@16384 -> peak 16384
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0], 0.5);
});

test("LevelTap: big buffer -> one event per 50ms with per-frame peaks", () => {
  const t = new LevelTap();
  const got = [];
  t.on("level", (v) => got.push(v));
  // 3 frames: quiet, medium, loud; plus a partial 4th that stays pending
  const buf = Buffer.concat([
    pcmConst(800, 4096),   // 50ms @ 0.125
    pcmConst(800, 12288),  // 50ms @ 0.375
    pcmConst(800, 28672),  // 50ms @ 0.875
    pcmConst(400, 32767),  // 25ms partial — not emitted
  ]);
  t.push(buf);
  assert.deepStrictEqual(got, [0.125, 0.375, 0.875]);
});

test("LevelTap: close stops emission, double-close safe", () => {
  const t = new LevelTap();
  const got = [];
  t.on("level", (v) => got.push(v));
  t.push(pcmConst(800, 32767));
  assert.strictEqual(got.length, 1);
  t.close();
  t.close(); // idempotent
  t.push(pcmConst(800, 32767)); // ignored after close
  assert.strictEqual(got.length, 1);
});

test("FileSource: level events in realtime mode (paced ~20Hz)", { timeout: 10000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-lvl-"));
  const f = path.join(dir, "rt.pcm");
  // 1s: first half quiet, second half loud
  fs.writeFileSync(f, Buffer.concat([pcmConst(8000, 2048), pcmConst(8000, 24576)]));
  const src = new FileSource(f, { realtime: true });
  const levels = [];
  const end = new Promise((r) => src.on("end", r));
  src.on("level", (v) => levels.push(v));
  const t0 = Date.now();
  src.start();
  await end;
  const dt = Date.now() - t0;
  assert.ok(levels.length >= 15, `expected ~20 levels/s, got ${levels.length} in ${dt}ms`);
  assert.ok(levels.length <= 30, `too many levels (${levels.length}) — pacing broken`);
  assert.ok(levels[0] < 0.2, `first half should be quiet (got ${levels[0]})`);
  assert.ok(levels[levels.length - 1] > 0.6, `second half should be loud (got ${levels[levels.length - 1]})`);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test("FileSource: level events fire in fast (default) mode too, before stop()", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-lvl2-"));
  const f = path.join(dir, "fast.pcm");
  fs.writeFileSync(f, pcmConst(800, 32767)); // exactly one 50ms frame
  const src = new FileSource(f);
  const levels = [];
  const end = new Promise((r) => src.on("end", r));
  src.on("level", (v) => levels.push(v));
  src.start();
  await end;
  // unpaced mode flushes the whole file at once — the tap fires per 50ms
  // frame just like the live arecord path, then closes with the source
  assert.strictEqual(levels.length, 1);
  assert.ok(Math.abs(levels[0] - 1) < 1e-4, `peak ~1, got ${levels[0]}`);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});
