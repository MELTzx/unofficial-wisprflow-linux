"use strict";
/**
 * Device-code auth for the Wispr Flow cloud, reconstructed from the official
 * bundle's auth flow (see protocol-spec.md §1):
 *   1. mint device_code (uuid), keep 15 min
 *   2. user opens https://wisprflow.ai/login?device_code=<uuid>
 *   3. poll GET /api/device/poll?device_code=<uuid> -> {status, access_token, refresh_token}
 *
 * M6 silent renewal (live-verified 23 Nov 2026): the bundle's own
 * completeDeviceCodeWithToken() helper — POST /device/complete with
 * Authorization: <access_token> and body {device_code:<fresh uuid>,
 * access_token, refresh_token} — blesses the fresh code; GET /device/poll
 * then returns status "complete" with a usable token pair. The server
 * currently echoes the same pair (no rotation), but we persist whatever it
 * returns. This gives browserless renewal for as long as the server honors
 * the device/complete route; if it starts refusing (401/403), renewal
 * degrades to the interactive device login.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");

const LOGIN_BASE = "https://wisprflow.ai";
const API_BASE = "https://api.wisprflow.ai";
// Live-verified 21 Nov 2026: GET {API_BASE}/device/poll?device_code=<uuid>
// returns {"status":"pending","access_token":null,...} for unknown codes.
const POLL_URL = (dc) => `${API_BASE}/device/poll?device_code=${encodeURIComponent(dc)}`;
const DEVICE_CODE_TTL_MS = 15 * 60 * 1000;
const POLL_INTERVAL_MS = 2000;
const POLL_MAX_MS = 15 * 60 * 1000;
const COMPLETE_URL = `${API_BASE}/device/complete`;
// refresh when the access token expires within this window
const REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;
// silentRenew concurrency guard + short retry cooldown after a failure
let renewInFlight = null;
let renewCooldownUntil = 0;
const RENEW_COOLDOWN_MS = 60 * 1000;

function configDir() {
  const dir = process.env.WISPR_CLEANROOM_CONFIG ||
    path.join(os.homedir(), ".config", "wispr-cleanroom");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function tokenPath() { return path.join(configDir(), "auth.json"); }

function loadToken() {
  try {
    const j = JSON.parse(fs.readFileSync(tokenPath(), "utf8"));
    if (j.access_token) return j;
    return null;
  } catch { return null; }
}

function saveToken(t) {
  const p = tokenPath();
  fs.writeFileSync(p, JSON.stringify(t, null, 1), { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch {}
  return p;
}

function clearToken() {
  try { fs.unlinkSync(tokenPath()); } catch {}
}

function jwtClaims(token) {
  try {
    const part = token.split(".")[1];
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch { return {}; }
}

function jwtExpiresAt(token) {
  const c = jwtClaims(token);
  return typeof c.exp === "number" ? c.exp * 1000 : null;
}

async function pollOnce(deviceCode) {
  try {
    const res = await fetch(POLL_URL(deviceCode), { method: "GET", signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { error: `HTTP ${res.status} from device/poll` };
    const data = await res.json();
    return { data, path: "/device/poll" };
  } catch (e) { return { error: `poll failed: ${e.message}` }; }
}

/**
 * Full interactive login. Returns {access_token, refresh_token?, userId, email?}.
 * Prints the login URL; the human approves it in a browser.
 * opts.signal: AbortSignal — cancels the poll loop (tests, CLI timeout).
 */
async function deviceLogin(log = console.log, opts = {}) {
  const signal = opts.signal ?? null;
  const onUrl = opts.onUrl ?? null; // daemon GUI renewal: open browser for the user
  const deviceCode = crypto.randomUUID();
  const url = `${LOGIN_BASE}/login?device_code=${encodeURIComponent(deviceCode)}&auto_signin=true&skip_default_trial=true`;
  log("=== Wispr Flow clean-room device login ===");
  log("Open this URL in a browser, sign in, and approve this device:");
  log(`  ${url}`);
  if (onUrl) { try { await onUrl(url); } catch (e) { log(`[auth] browser open failed: ${e.message}`); } }
  log(`Code expires in ${DEVICE_CODE_TTL_MS / 60000} min. Polling...`);
  const start = Date.now();
  while (Date.now() - start < Math.min(POLL_MAX_MS, DEVICE_CODE_TTL_MS)) {
    if (signal?.aborted) throw new Error("login aborted");
    const r = await pollOnce(deviceCode);
    if (r.error) throw new Error(r.error);
    const d = r.data ?? {};
    if (d.status === "complete" && d.access_token) {
      const claims = jwtClaims(d.access_token);
      const t = {
        access_token: d.access_token,
        refresh_token: d.refresh_token ?? null,
        user_id: claims.sub ?? null,
        email: claims.email ?? null,
        session_id_claim: claims.session_id ?? null,
        obtained_at: new Date().toISOString(),
        poll_path: r.path,
      };
      const p = saveToken(t);
      log(`Login complete. Token saved to ${p} (user ${t.email ?? t.user_id ?? "?"}).`);
      return t;
    }
    // pending / anything else: keep polling quietly
    await new Promise(res => setTimeout(res, POLL_INTERVAL_MS));
  }
  throw new Error("Device-code login timed out (15 min).");
}

/**
 * Silent browserless renewal: bless a fresh device_code with the current
 * token pair via /device/complete (the bundle's completeDeviceCodeWithToken
 * route), then poll it back. Persists and returns the new pair, or null when
 * the server refuses (401/403/4xx) — caller falls back to interactive login.
 * Never logs token material.
 */
async function silentRenew(log = () => {}, opts = {}) {
  const t = loadToken();
  if (!t?.access_token) return null;
  if (renewInFlight) return renewInFlight;
  if (Date.now() < renewCooldownUntil) return null;
  renewInFlight = (async () => {
    try {
      const dc = opts.deviceCode || crypto.randomUUID();
      const res = await fetch(COMPLETE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: t.access_token },
        body: JSON.stringify({
          device_code: dc,
          access_token: t.access_token,
          refresh_token: t.refresh_token ?? "",
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        log(`[auth] silent renew: /device/complete refused (HTTP ${res.status})`);
        renewCooldownUntil = Date.now() + RENEW_COOLDOWN_MS;
        return null;
      }
      const done = await res.json().catch(() => null);
      if (!done || done.status !== "ok") {
        log("[auth] silent renew: /device/complete did not accept (no ok status)");
        renewCooldownUntil = Date.now() + RENEW_COOLDOWN_MS;
        return null;
      }
      const p = await pollOnce(dc);
      if (p.error) {
        log(`[auth] silent renew: poll failed (${p.error})`);
        renewCooldownUntil = Date.now() + RENEW_COOLDOWN_MS;
        return null;
      }
      const d = p.data ?? {};
      if (d.status === "complete" && d.access_token) {
        const claims = jwtClaims(d.access_token);
        const nt = {
          access_token: d.access_token,
          refresh_token: d.refresh_token ?? t.refresh_token ?? null,
          user_id: claims.sub ?? t.user_id ?? null,
          email: d.email ?? claims.email ?? t.email ?? null,
          session_id_claim: claims.session_id ?? null,
          obtained_at: new Date().toISOString(),
          renewed_via: "device_complete",
          poll_path: p.path,
        };
        saveToken(nt);
        log("[auth] silent renew: token refreshed via /device/complete");
        return nt;
      }
      log(`[auth] silent renew: poll status ${d.status ?? "?"} (not complete)`);
      renewCooldownUntil = Date.now() + RENEW_COOLDOWN_MS;
      return null;
    } catch (e) {
      log(`[auth] silent renew error: ${e.message}`);
      renewCooldownUntil = Date.now() + RENEW_COOLDOWN_MS;
      return null;
    } finally {
      renewInFlight = null;
    }
  })();
  return renewInFlight;
}

/**
 * Get a usable access token: cached-and-fresh, silently renewed when it
 * expires within REFRESH_MARGIN_MS, interactive device login only as the
 * last resort (or when force=true / no token at all).
 */
async function ensureToken(log = console.log, { force = false, signal = null } = {}) {
  const t = loadToken();
  if (t?.access_token && !force) {
    const exp = jwtExpiresAt(t.access_token);
    const fresh = exp === null || exp > Date.now() + REFRESH_MARGIN_MS;
    if (fresh) return t;
    log("[auth] token inside refresh margin; attempting silent renewal");
    const nt = await silentRenew(log);
    if (nt) return nt;
    if (exp !== null && exp > Date.now() + 60000) {
      // still valid for a while — keep using it, renewal retried later
      log("[auth] silent renewal unavailable; current token still valid, will retry");
      return t;
    }
  }
  return deviceLogin(log, { signal });
}

module.exports = { deviceLogin, ensureToken, silentRenew, loadToken, clearToken, jwtClaims, jwtExpiresAt, tokenPath, LOGIN_BASE, REFRESH_MARGIN_MS, _resetForTest: () => { renewInFlight = null; renewCooldownUntil = 0; } };
