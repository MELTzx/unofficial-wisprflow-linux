"use strict";
/** Unit tests: status reporter (in-memory sink, no notifications). */
const { test } = require("node:test");
const assert = require("node:assert");
const { makeStatus, truncate } = require("../src/status");

class Sink {
  constructor() { this.lines = []; }
  write(s) { this.lines.push(s); }
}
const noNotifier = async () => false;

test("status lines format", () => {
  const sink = new Sink();
  const s = makeStatus({}, { sink, notifier: noNotifier });
  s.recording("Ctrl+Alt+Space");
  s.transcribing();
  s.injected(12, "hello world");
  s.error("boom");
  assert.match(sink.lines[0], /recording/);
  assert.match(sink.lines[1], /transcribing/);
  assert.match(sink.lines[2], /injected 12 chars/);
  assert.match(sink.lines[3], /boom/);
});

test("notify=false suppresses notifier, console still prints", async () => {
  const sink = new Sink();
  let called = 0;
  const s = makeStatus({ notify: false }, { sink, notifier: async () => { called++; return true; } });
  s.recording("X");
  s.transcribing();
  s.injected(1, "a");
  await Promise.resolve();
  assert.strictEqual(called, 0);
  assert.strictEqual(sink.lines.length, 3);
});

test("notify default (true) calls notifier", async () => {
  const sink = new Sink();
  let called = 0;
  const s = makeStatus({}, { sink, notifier: async (t, b) => { called++; return true; } });
  s.recording("X");
  s.error("x");
  assert.strictEqual(called, 2);
});

test("truncate at 60 chars", () => {
  assert.strictEqual(truncate("short"), "short");
  assert.strictEqual(truncate("x".repeat(100)).length, 60);
  assert.match(truncate("x".repeat(100)), /…$/);
});
