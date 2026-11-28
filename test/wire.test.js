"use strict";
/**
 * Local wire tests: verifies our .proto round-trips messages byte-for-byte
 * through protobufjs and that helpers work. No network.
 */
const protobuf = require("protobufjs");
const { loadRoot } = require("../src/proto");
const client = require("../src/client");

async function runSelftest(log = console.log) {
  let fails = 0;
  const ok = (name, cond, extra) => {
    if (cond) log(`  PASS ${name}`);
    else { fails++; log(`  FAIL ${name}${extra ? " — " + extra : ""}`); }
  };

  log("== flow_api.proto loads ==");
  let root;
  try { root = await loadRoot(); ok("proto parse", true); }
  catch (e) { ok("proto parse", false, e.message); return false; }

  log("== message round-trips ==");
  // Request with init
  const Request = root.lookup("flow_api.v1.Request");
  const initReq = Request.fromObject({
    init: {
      metadata: {
        userId: "0f9d3b56-6e92-4c1f-9a41-3d1d0e5a7b21",
        sessionId: "11111111-2222-3333-4444-555555555555",
        requestId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        audioEncoding: 1, environment: 1,
        client: { name: "Wispr Flow", platform: 1, version: { major: 1, minor: 6, patch: 1337 } },
        debug: false, referralCode: "", alwaysWaitScribe: false,
      },
      preferences: { language: [1], styleConfig: { generalStyle: { other: 2, personal: 2, work: 2, email: 2 } } },
    },
  });
  const initBytes = Request.encode(initReq).finish();
  const initBack = Request.decode(initBytes);
  ok("init round-trip", initBack.init.metadata.client.name === "Wispr Flow" &&
    initBack.init.metadata.audioEncoding === 1 &&
    initBack.init.metadata.client.version.patch === 1337);
  ok("init bytes non-trivial", initBytes.length > 60, `len=${initBytes.length}`);

  // Request with payload audio
  const audioReq = Request.fromObject({ payload: { audioPackets: { items: [Buffer.alloc(3200, 7), Buffer.alloc(3200, 9)] } } });
  const audioBytes = Request.encode(audioReq).finish();
  const audioBack = Request.decode(audioBytes);
  ok("audio round-trip", audioBack.payload.audioPackets.items.length === 2 &&
    audioBack.payload.audioPackets.items[0].length === 3200);

  // commit
  const commitBack = Request.decode(Request.encode(Request.fromObject({ commit: 1 })).finish());
  ok("commit round-trip", commitBack.commit === 1);

  // Response with result + heartbeat
  const Response = root.lookup("flow_api.v1.Response");
  const respBytes = Response.encode(Response.fromObject({
    result: { output: { plaintext: "hello world", html: "hello world", numTokens: 2 }, status: 1 },
    heartbeat: { audioReceivedSeconds: 1.25, commitAck: true },
  })).finish();
  const respBack = Response.decode(respBytes);
  ok("response round-trip", respBack.result.output.plaintext === "hello world" &&
    respBack.heartbeat.commitAck === true && respBack.result.status === 1);

  log("== helpers ==");
  // wav chunker: build a minimal 16kHz wav
  const { wavToChunks } = client;
  const mkWav = (ms) => {
    const n = Math.floor(16000 * ms / 1000) * 2;
    const data = Buffer.alloc(n, 3);
    const hdr = Buffer.alloc(44);
    hdr.write("RIFF", 0, "ascii"); hdr.writeUInt32LE(36 + n, 4); hdr.write("WAVE", 8, "ascii");
    hdr.write("fmt ", 12, "ascii"); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20);
    hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(16000, 24); hdr.writeUInt32LE(32000, 28);
    hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
    hdr.write("data", 36, "ascii"); hdr.writeUInt32LE(n, 40);
    return Buffer.concat([hdr, data]);
  };
  const chunks = wavToChunks(mkWav(1250)); // 1.25s -> 32000 bytes -> 13 x 100ms (last partial)
  ok("wav chunk count", chunks.length === 13, `got ${chunks.length}`);
  ok("wav chunk sizes", chunks[0].length === 3200 && chunks[12].length === 1600,
    `first=${chunks[0]?.length} last=${chunks[12]?.length}`);

  // metadata builder
  const { buildMetadata } = client;
  process.env.WISPR_BASETEN_KEY = "TEST_KEY_FOR_SELFTEST";
  const md = buildMetadata("TESTTOKEN");
  ok("metadata has auth", md.get("authorization")[0] === "Bearer TESTTOKEN");
  ok("metadata baseten key", md.get("baseten-authorization")[0] === "Api-Key TEST_KEY_FOR_SELFTEST");
  ok("metadata model id", md.get("baseten-model-id")[0] === "model-v31pl413");

  log(fails === 0 ? "SELFTEST: all pass" : `SELFTEST: ${fails} failure(s)`);
  return fails === 0;
}

if (require.main === module) {
  runSelftest().then(ok => process.exit(ok ? 0 : 1));
}
module.exports = { runSelftest };