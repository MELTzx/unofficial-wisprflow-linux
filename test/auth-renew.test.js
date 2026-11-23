"use strict";
/**
 * M6 auth-resilience tests: silentRenew via the /device/complete route and
 * ensureToken's margin logic. All network calls are mocked (global fetch),
 * all token state lives in a temp config dir — no real tokens, no network.
 */
const { test, mock } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const auth = require("../src/auth");

// module-level renew guard/cooldown must not leak across tests
test("auth-renew setup", () => { auth._resetForTest(); });
// (each test re-invokes _resetForTest via this suite's first test only; tests
// below that exercise the guard explicitly do their own resets)
function resetAuth() { auth._resetForTest(); }

function tempConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wispr-auth-"));
  const prev = process.env.WISPR_CLEANROOM_CONFIG;
  process.env.WISPR_CLEANROOM_CONFIG = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.WISPR_CLEANROOM_CONFIG;
    else process.env.WISPR_CLEANROOM_CONFIG = prev;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function jwt(sub, expiresAtSec) {
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, exp: expiresAtSec })}.sig`;
}

/** install a fetch mock; returns { calls, restore } */
function mockFetch(t, handler) {
  const calls = [];
  const real = global.fetch;
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers || {} });
    return handler(calls[calls.length - 1]);
  };
  t.after(() => { global.fetch = real; });
  return calls;
}

test("silentRenew: complete->poll happy path persists the returned pair", async (t) => {
  resetAuth();
  const dir = tempConfig(t);
  const oldPair = { access_token: jwt("user-old", Math.floor(Date.now() / 1000) + 3600), refresh_token: "rt-old" };
  fs.writeFileSync(auth.tokenPath(), JSON.stringify(oldPair));
  const newPair = { status: "complete", access_token: jwt("user-new", Math.floor(Date.now() / 1000) + 7200), refresh_token: "rt-new", email: "x@y.z" };
  mockFetch(t, (c) => {
    if (c.url.includes("/device/complete")) {
      assert.strictEqual(c.method, "POST");
      assert.strictEqual(c.headers.Authorization, oldPair.access_token); // raw token, no Bearer
      assert.strictEqual(c.body.device_code, "fresh-code"); // caller-supplied code flows through
      return { ok: true, status: 200, json: async () => ({ status: "ok" }), text: async () => "" };
    }
    // poll
    return { ok: true, status: 200, json: async () => newPair, text: async () => "" };
  });
  const nt = await auth.silentRenew(() => {}, { deviceCode: "fresh-code" });
  assert.ok(nt, "renew returns the new pair");
  assert.strictEqual(nt.access_token, newPair.access_token);
  assert.strictEqual(nt.renewed_via, "device_complete");
  const stored = JSON.parse(fs.readFileSync(auth.tokenPath(), "utf8"));
  assert.strictEqual(stored.access_token, newPair.access_token);
  assert.strictEqual(stored.refresh_token, "rt-new");
});

test("silentRenew: server refusal (401) -> null, nothing persisted", async (t) => {
  resetAuth();
  const dir = tempConfig(t);
  const oldPair = { access_token: jwt("user-old", Math.floor(Date.now() / 1000) + 3600), refresh_token: "rt-old" };
  fs.writeFileSync(auth.tokenPath(), JSON.stringify(oldPair));
  mockFetch(t, () => ({ ok: false, status: 401, json: async () => ({ detail: "nope" }), text: async () => "" }));
  const nt = await auth.silentRenew(() => {});
  assert.strictEqual(nt, null);
  const stored = JSON.parse(fs.readFileSync(auth.tokenPath(), "utf8"));
  assert.strictEqual(stored.access_token, oldPair.access_token);
});

test("silentRenew: no token -> null without network", async (t) => {
  resetAuth();
  tempConfig(t);
  let fetchCalls = 0;
  mockFetch(t, () => { fetchCalls++; return { ok: true, status: 200, json: async () => ({}) }; });
  assert.strictEqual(await auth.silentRenew(() => {}), null);
  assert.strictEqual(fetchCalls, 0);
});

test("silentRenew: concurrent calls share one in-flight promise", async (t) => {
  resetAuth();
  const dir = tempConfig(t);
  fs.writeFileSync(auth.tokenPath(), JSON.stringify({ access_token: jwt("u", 4102444800), refresh_token: "r" }));
  let completeCalls = 0;
  mockFetch(t, (c) => {
    if (c.url.includes("/device/complete")) { completeCalls++; }
    return { ok: true, status: 200, json: async () => (c.url.includes("/device/complete") ? { status: "ok" } : { status: "complete", access_token: jwt("u2", 4102444800), refresh_token: "r2" }) };
  });
  const [a, b] = await Promise.all([auth.silentRenew(() => {}), auth.silentRenew(() => {})]);
  assert.strictEqual(completeCalls, 1, "single flight");
  assert.strictEqual(a, b);
});

test("ensureToken: fresh token returned as-is without network", async (t) => {
  resetAuth();
  tempConfig(t);
  const fresh = { access_token: jwt("u", Math.floor(Date.now() / 1000) + 7 * 24 * 3600), refresh_token: "r" };
  fs.writeFileSync(auth.tokenPath(), JSON.stringify(fresh));
  let fetchCalls = 0;
  mockFetch(t, () => { fetchCalls++; return { ok: true, status: 200, json: async () => ({}) }; });
  const got = await auth.ensureToken(() => {});
  assert.strictEqual(got.access_token, fresh.access_token);
  assert.strictEqual(fetchCalls, 0);
});

test("ensureToken: inside margin -> silentRenew replaces the token", async (t) => {
  resetAuth();
  tempConfig(t);
  const soon = { access_token: jwt("u", Math.floor(Date.now() / 1000) + 3600), refresh_token: "r" }; // 1h < 24h margin
  fs.writeFileSync(auth.tokenPath(), JSON.stringify(soon));
  const renewed = { status: "complete", access_token: jwt("u2", Math.floor(Date.now() / 1000) + 7 * 24 * 3600), refresh_token: "r2" };
  mockFetch(t, (c) => ({
    ok: true, status: 200,
    json: async () => (c.url.includes("/device/complete") ? { status: "ok" } : renewed),
    text: async () => "",
  }));
  const got = await auth.ensureToken(() => {});
  assert.strictEqual(got.access_token, renewed.access_token);
});

test("ensureToken: inside margin, renewal fails, still valid -> keeps current token", async (t) => {
  resetAuth();
  tempConfig(t);
  const soon = { access_token: jwt("u", Math.floor(Date.now() / 1000) + 3600), refresh_token: "r" };
  fs.writeFileSync(auth.tokenPath(), JSON.stringify(soon));
  mockFetch(t, () => ({ ok: false, status: 403, json: async () => ({}), text: async () => "" }));
  const got = await auth.ensureToken(() => {});
  assert.strictEqual(got.access_token, soon.access_token, "still-valid token kept");
});

test("ensureToken: expired + renewal fails -> ReLogin path (deviceLogin) is entered", async (t) => {
  resetAuth();
  tempConfig(t);
  // expired token + no refresh_token -> deviceLogin would mint a code and hit
  // the real login URL; the fetch mock intercepts, poll stays pending -> we
  // assert it does NOT return the expired token, then abort the login loop
  // so the test exits cleanly.
  const dead = { access_token: jwt("u", Math.floor(Date.now() / 1000) - 60), refresh_token: "r" };
  fs.writeFileSync(auth.tokenPath(), JSON.stringify(dead));
  mockFetch(t, (c) => {
    if (c.url.includes("/device/poll")) return { ok: true, status: 200, json: async () => ({ status: "pending", access_token: null }) };
    return { ok: true, status: 200, json: async () => ({ status: "ok" }), text: async () => "" };
  });
  const ac = new AbortController();
  const result = await Promise.race([
    auth.ensureToken(() => {}, { signal: ac.signal })
      .then((t2) => ({ returned: t2 }))
      .catch((e) => ({ aborted: e.message })),
    new Promise((r) => setTimeout(() => { ac.abort(); r({ stillWaiting: true }); }, 800)),
  ]);
  assert.ok(result.stillWaiting || result.aborted, "must not hand back the expired token (login flow entered)");
  // give the loop one tick to observe the abort and throw
  await new Promise((r) => setTimeout(r, 100));
});

test("ensureToken: no exp claim and not forced -> treated as fresh", async (t) => {
  resetAuth();
  tempConfig(t);
  const odd = { access_token: "not-a-jwt", refresh_token: "r" };
  fs.writeFileSync(auth.tokenPath(), JSON.stringify(odd));
  let fetchCalls = 0;
  mockFetch(t, () => { fetchCalls++; return { ok: true, status: 200, json: async () => ({}) }; });
  const got = await auth.ensureToken(() => {});
  assert.strictEqual(got.access_token, "not-a-jwt");
  assert.strictEqual(fetchCalls, 0);
});
