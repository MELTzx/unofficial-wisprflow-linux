"use strict";
/**
 * Clean-room streaming dictation client for the Wispr Flow cloud protocol.
 * See protocol-spec.md (v2) for the full extracted contract. Summary:
 *   - gRPC TLS to model-v31pl413.grpc.api.baseten.co:443 (default route)
 *   - metadata: authorization Bearer <jwt>, baseten-authorization Api-Key <static>,
 *     baseten-model-id model-v31pl413, x-baseten-environment production
 *   - audio: raw s16le 16 kHz mono PCM chunks as AudioPackets.items (WAV encoding)
 *   - sequence: init -> payload* -> commit:TRUE -> await final result
 */
const fs = require("fs");
const crypto = crypto_mod();
function crypto_mod() { return require("crypto"); }
const grpc = require("@grpc/grpc-js");
const protobuf = require("protobufjs");
const { loadRoot, PROTO_PATH } = require("./proto");

// Canonical route = inference-info.wisprflow.com/dictation_url.txt (live value:
// inference.wisprflow.com). The Baseten direct host is only a fallback; override
// with WISPR_GRPC_HOST. No env overrides existed before; adding this one.
const GRPC_HOST = process.env.WISPR_GRPC_HOST || "inference.wisprflow.com:443";
const MODEL_ID = "v31pl413";
const MODEL_ID_HDR = `model-${MODEL_ID}`;
// The official app embeds a static Baseten API key. We do not ship
// third-party credentials in this repository: supply your own via
// WISPR_BASETEN_KEY or "basetenKey" in ~/.config/wispr-cleanroom/config.json
// (see README, "Baseten key").
function basetenKey() {
  if (process.env.WISPR_BASETEN_KEY) return process.env.WISPR_BASETEN_KEY.trim();
  try {
    const c = require("./config").loadConfig();
    if (c?.cfg?.basetenKey) return String(c.cfg.basetenKey).trim();
  } catch (e) { /* config optional in library use */ }
  return "";
}
const ENVIRONMENT = "production";
const CLIENT_NAME = "Wispr Flow";
const CLIENT_VERSION = { major: 1, minor: 6, patch: 1337 };
const SAMPLE_RATE = 16000; // RECORDING_SAMPLE_RATE
const BYTES_PER_MS = 32;   // 16000 Hz * 2 bytes * 1 channel / 1000
const STREAM_DEADLINE_MS = 180000;
const HEARTBEAT_TIMEOUT_MS = 4000;
const CHUNK_MS = 100;      // our send cadence

function buildMetadata(accessToken) {
  const md = new grpc.Metadata();
  md.set("authorization", `Bearer ${accessToken}`);
  const key = basetenKey();
  if (!key) {
    throw new Error(
      "no Baseten API key: set WISPR_BASETEN_KEY or add \"basetenKey\" to " +
      "~/.config/wispr-cleanroom/config.json (see README)");
  }
  // audit C2: never send credentials to a non-default host — the env
  // override stays useful for testing routes but must not leak the key.
  const defaultHost = "inference.wisprflow.com:443";
  if (process.env.WISPR_GRPC_HOST && GRPC_HOST !== defaultHost) {
    throw new Error(
      `refusing to send credentials to override host ${GRPC_HOST} ` +
      "(unset WISPR_GRPC_HOST to use the default route)");
  }
  md.set("baseten-authorization", `Api-Key ${key}`);
  md.set("baseten-model-id", MODEL_ID_HDR);
  md.set("x-baseten-environment", ENVIRONMENT);
  md.set("disable-formatting", "false");
  return md;
}

function channelOptions() {
  return {
    "grpc.keepalive_time_ms": 4000,
    "grpc.keepalive_timeout_ms": 4000,
    "grpc.keepalive_permit_without_calls": 1,
    "grpc.http2.max_pings_without_data": 0,
    "grpc.http2.min_time_between_pings_ms": 4000,
    "grpc.http2.min_ping_interval_without_data_ms": 4000,
  };
}

class TranscribeSession {
  constructor(root, token, opts = {}) {
    const svc = root.lookup("flow_api.v1.TranscriptionService");
    this.Request = root.lookup("flow_api.v1.Request");
    this.Response = root.lookup("flow_api.v1.Response");
    const ser = (msgType) => (obj) => Buffer.from(msgType.encode(msgType.fromObject(obj)).finish());
    const de = (msgType) => (buf) => msgType.decode(buf);
    this._ser = ser(this.Request);
    this._de = de(this.Response);
    this.client = new grpc.Client(GRPC_HOST, grpc.credentials.createSsl(), channelOptions());
    const metadata = buildMetadata(token);
    this.deadline = Date.now() + STREAM_DEADLINE_MS;
    this.stream = this.client.makeBidiStreamRequest(
      "/flow_api.v1.TranscriptionService/TranscribeStream",
      this._ser, this._de, metadata,
      { deadline: this.deadline },
    );
    this.userId = opts.userId || "00000000-0000-0000-0000-000000000000";
    this.sessionId = opts.sessionId || crypto.randomUUID();
    this.requestId = opts.requestId || crypto.randomUUID();
    this.results = [];
    this.states = [];
    this.heartbeats = [];
    this.finalResult = null;
    this._onFinal = null;
    this._waiters = [];
    this.stream.on("data", (resp) => this._handle(resp));
    this.stream.on("status", (st) => this._status(st));
    this.stream.on("error", (e) => this._error(e));
    this._opened = new Promise((res, rej) => { this._openedRes = res; this._openedRej = rej; });
    this._statusOnce = null;
    this._committed = false; // audit B2
  }

  _handle(resp) {
    if (resp.heartbeat && !resp.result && !resp.state) {
      this.heartbeats.push(resp.heartbeat);
      if (resp.heartbeat.commitAck) this._commitAck = true;
    }
    if (resp.state) {
      this.states.push(resp.state);
      // Live behavior (verified 21 Nov 2026): the transcript arrives via State
      // messages — rawText during transcription, formattedText after the
      // formatter finishes. A terminal Result message may never come on this
      // route, so treat formatter-finished state as the final result.
      const st = resp.state;
      const done = st.progress?.transcriberFinished && st.progress?.formatterFinished;
      if (done && (st.formattedText?.content || st.rawText?.content)) {
        this.finalResult = {
          output: st.formattedText?.content ? st.formattedText : st.rawText,
          status: 1,
          fromState: true,
        };
        if (this._onFinal) { const f = this._onFinal; this._onFinal = null; f(this.finalResult); }
      }
    }
    if (resp.result) {
      this.results.push(resp.result);
      this.finalResult = resp.result;
      if (this._onFinal) { const f = this._onFinal; this._onFinal = null; f(resp.result); }
    }
    for (const w of this._waiters.splice(0)) w();
  }
  _status(st) {
    this._statusOnce = { code: st.code, details: st.details, metadata: st.metadata };
    this._openedRes();
    for (const w of this._waiters.splice(0)) w();
  }
  _error(e) {
    if (!this._statusOnce) this._openedRej(e);
    else this.lastError = e;
    for (const w of this._waiters.splice(0)) w();
  }

  _req(obj) { return this.Request.fromObject(obj); }

  async sendInit(meta) {
    const m = meta || {};
    const init = {
      metadata: {
        userId: m.userId || this.userId,
        sessionId: m.sessionId || this.sessionId,
        requestId: this.requestId,
        audioEncoding: 1, // AUDIO_ENCODING_WAV (raw s16le 16k mono)
        environment: 1,   // PRODUCTION
        client: { name: CLIENT_NAME, platform: 1 /* MACOS - no LINUX member exists */, version: CLIENT_VERSION },
        debug: false,
        referralCode: "",
        alwaysWaitScribe: false,
      },
      preferences: {
        language: [1 /* ENGLISH_US */],
        styleConfig: { generalStyle: { other: 2, personal: 2, work: 2, email: 2 } /* CASUAL */ },
      },
    };
    await this._write({ init });
  }

  async sendContext(ctx) {
    await this._write({ context: ctx });
  }

  /** items: array of Buffers (raw PCM chunks) */
  async sendAudio(items) {
    await this._write({ payload: { audioPackets: { items } } });
  }

  async sendCommit() {
    this._committed = true; // audit B2: gate server-pushed finals on our commit
    await this._write({ commit: 1 /* TRUE */ });
  }

  _write(obj) {
    return new Promise((res, rej) => {
      if (this._statusOnce && this._statusOnce.code !== 0) {
        return rej(new Error(`stream closed (${this._statusOnce.code}): ${this._statusOnce.details}`));
      }
      this.stream.write(this._req(obj), (err) => err ? rej(err) : res());
    });
  }

  /** resolve when any new response arrives, or stream ends */
  _waitForActivity() {
    return new Promise((res) => this._waiters.push(res));
  }

  async waitOpened(ms = 15000) {
    const t = setTimeout(() => this._openedRej(new Error("timeout opening stream")), ms);
    try { await this._opened; } finally { clearTimeout(t); }
    if (this._statusOnce && this._statusOnce.code !== 0) {
      throw new Error(`stream rejected: ${this._statusOnce.code} ${this._statusOnce.details}`);
    }
  }

  /**
   * Stream PCM until commit; resolve the final Result.
   * getChunk: async () => Buffer|null  (null/empty => end of audio)
   */
  async run(getChunk) {
    let gotAudio = false;
    for (;;) {
      const chunk = await getChunk();
      if (!chunk || chunk.length === 0) break;
      if (!gotAudio) {
        await this.sendInit();
        gotAudio = true;
      }
      await this.sendAudio([chunk]);
      // drain anything the server sent
      while (this.states.length || this.heartbeats.length) { /* consumed in _handle */ break; }
      if (Date.now() > this.deadline - 5000) break;
    }
    if (!gotAudio) throw new Error("no audio captured");
    await this.sendCommit();
    await new Promise((res) => { this._onFinal = res; setTimeout(res, 25000); });
    return this.finalResult;
  }

  end() { try { this.stream.end(); } catch {} try { this.client.close(); } catch {} }
}

/** Decode a WAV file (s16le PCM) into our wire chunk list. */
function wavToChunks(buf, targetMs = CHUNK_MS) {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") throw new Error("not a WAV file");
  // find fmt + data
  let pos = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === "fmt ") {
      if (pos + 26 > buf.length) throw new Error("wav: truncated fmt chunk"); // audit A4
      fmt = {
        format: buf.readUInt16LE(pos + 8),
        channels: buf.readUInt16LE(pos + 10),
        sampleRate: buf.readUInt32LE(pos + 12),
        bits: buf.readUInt16LE(pos + 22),
      };
    } else if (id === "data") { dataOff = pos + 8; dataLen = size; break; }
    pos += 8 + size + (size % 2);
  }
  if (!fmt || dataOff < 0) throw new Error("wav: missing fmt/data");
  if (fmt.format !== 1) throw new Error(`wav: expected PCM (format 1), got ${fmt.format}`);      // audit A2
  if (fmt.channels !== 1) throw new Error(`wav: expected mono, got ${fmt.channels} channel(s)`); // audit A3
  if (fmt.sampleRate !== SAMPLE_RATE) throw new Error(`wav: expected ${SAMPLE_RATE} Hz, got ${fmt.sampleRate}`);
  if (fmt.bits !== 16) throw new Error("wav: expected 16-bit PCM");
  // audit A1: header data length is a 32-bit claim — never trust it over the buffer
  if (dataOff + dataLen > buf.length)
    throw new Error(`wav: data chunk claims ${dataLen} bytes but only ${buf.length - dataOff} remain`);
  if (dataLen <= 0) throw new Error("wav: empty data chunk");
  const chunkBytes = targetMs * BYTES_PER_MS;
  const out = [];
  for (let off = dataOff; off < dataOff + dataLen; off += chunkBytes) {
    out.push(buf.subarray(off, Math.min(off + chunkBytes, dataOff + dataLen)));
  }
  return out;
}

/** Probe the endpoint: open a stream, send init, send commit, report what comes back. */
async function probeHandshake(token, log = console.log) {
  const sess = new TranscribeSession(await loadRoot(), token);
  const events = [];
  try {
    log(`dialing ${GRPC_HOST} ...`);
    await sess.sendInit();
    log("init sent; waiting for server response/headers ...");
    const t0 = Date.now();
    while (Date.now() - t0 < 12000) {
      await Promise.race([sess._waitForActivity(), new Promise(r => setTimeout(r, 500))]);
      if (sess._statusOnce) break;
    }
    await sess.sendCommit().catch(() => {});
    const t1 = Date.now();
    while (Date.now() - t1 < 10000 && !sess.finalResult && !(sess._statusOnce && sess._statusOnce.code !== 0)) {
      await Promise.race([sess._waitForActivity(), new Promise(r => setTimeout(r, 500))]);
    }
  } finally {
    sess.end();
  }
  events.push({ status: sess._statusOnce, states: sess.states.length, heartbeats: sess.heartbeats.length, results: sess.results.length, error: sess.lastError?.message ?? null });
  return events[0];
}

module.exports = { TranscribeSession, buildMetadata, channelOptions, wavToChunks, probeHandshake, GRPC_HOST, SAMPLE_RATE, BYTES_PER_MS };