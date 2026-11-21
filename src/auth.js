"use strict";
/**
 * Device-code auth for the Wispr Flow cloud, reconstructed from the official
 * bundle's auth flow (see protocol-spec.md §1):
 *   1. mint device_code (uuid), keep 15 min
 *   2. user opens https://wisprflow.ai/login?device_code=<uuid>
 *   3. poll GET /api/device/poll?device_code=<uuid> -> {status, access_token, refresh_token}
 * Token stored locally with 0600. No refresh (bundle's anon key is redacted);
 * re-run login when the JWT expires.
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
 */
async function deviceLogin(log = console.log) {
  const deviceCode = crypto.randomUUID();
  const url = `${LOGIN_BASE}/login?device_code=${encodeURIComponent(deviceCode)}&auto_signin=true&skip_default_trial=true`;
  log("=== Wispr Flow clean-room device login ===");
  log("Open this URL in a browser, sign in, and approve this device:");
  log(`  ${url}`);
  log(`Code expires in ${DEVICE_CODE_TTL_MS / 60000} min. Polling...`);
  const start = Date.now();
  while (Date.now() - start < Math.min(POLL_MAX_MS, DEVICE_CODE_TTL_MS)) {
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

/** Get a usable access token: cached-and-unexpired, else interactive login. */
async function ensureToken(log = console.log) {
  const t = loadToken();
  if (t?.access_token) {
    const exp = jwtExpiresAt(t.access_token);
    if (exp === null || exp > Date.now() + 60000) return t;
    log("Cached token expired; starting fresh device login.");
  }
  return deviceLogin(log);
}

module.exports = { deviceLogin, ensureToken, loadToken, clearToken, jwtClaims, jwtExpiresAt, tokenPath, LOGIN_BASE };
