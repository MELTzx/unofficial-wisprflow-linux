"use strict";
/**
 * flow_api.v1 wire access: protobufjs root loaded from proto/flow_api.proto.
 * The service is defined with .proto-defined RPCs; we only use the runtime
 * message types for encode/verify and drive the call ourselves via makeClient.
 */
const path = require("path");
const protobuf = require("protobufjs");

const PROTO_PATH = path.join(__dirname, "..", "proto", "flow_api.proto");

async function loadRoot() {
  return protobuf.load(PROTO_PATH);
}

module.exports = { loadRoot, PROTO_PATH };
