# Security audit report — wispr-flow-linux-cleanroom

**Method:** [Cloudflare security-audit-skill](https://github.com/cloudflare/security-audit-skill) multi-phase discipline, executed 28 Nov 2026.
**Target:** wispr-flow-linux-cleanroom @ `bf59eb1` (post-remediation; audit performed at `75485de` + fix commits).
**Profile:** standard, single-user Linux desktop application.
**Team:** 4 reconnaissance agents → 5 hunters (15 coverage units) → 2 adversarial verifiers. All findings below were **independently verified against source** before reporting; remediation was applied and regression-tested (133/133).

## Severity calibration

The comparable baseline is the official Wispr Flow desktop app itself (clean-room parity target) and the GNOME clipboard-indicator extension pattern. The product is a single-user desktop tool: every same-UID process already owns the account (token file, mic, keyboard). Findings are rated against that reality — "same-user process can X" is capped at Medium unless it crosses a boundary the comparable also protects.

## Findings summary

| ID | Sev (post-verify) | Status | One line |
|---|---|---|---|
| B1/C7 | High (impact) / Medium (likelihood) | **fixed** @ `bf59eb1` | Cloud transcript control chars became real keystrokes: `\n` → Return on X11 (executes commands in a focused terminal), tab/ESC/bidi reach uinput and clipboard |
| B2 | Medium | **fixed** | Server could push arbitrary "transcript" text at any stream moment; error-status Results accepted as transcripts |
| A-F2 | Medium | **fixed** | D-Bus name stealable (`ALLOW_REPLACEMENT`) → impostor daemon feeds the hotkey pipeline attacker text |
| D-1 | Medium | **fixed** | Full transcript JSON-logged to the gnome-shell journal on every utterance |
| SCM-01 | Medium | **fixed** | No committed lockfile — installs re-resolve caret ranges against the live registry |
| A-F1 | Medium (by design) | **documented** | No caller authentication on the session-bus service (session bus = same UID; standard GNOME-app posture, documented in README) |
| C11/C12 | Low-Medium | **fixed** (C11) | Blind clipboard restore could clobber a user copy; transcript exposed to clipboard managers for ~520 ms |
| C3 | Low | **fixed** | ydotool 0.1.8 fallback dropped the `--` argv guard |
| C2 | Low | **fixed** | `WISPR_GRPC_HOST` override would forward credentials to an arbitrary host |
| C5 | Low | **fixed** | No transcript length cap on inject paths |
| D-2 | Low | **fixed** | 60-char transcript fragment in journal/status lines (now opt-in) |
| D-3 | Low | **fixed** | TokenInfo disclosed account email over the bus |
| CFG-01 | Low | **fixed** | `deepMerge` prototype-swap primitive (no gadget found; filtered anyway) |
| CFG-04 | Low (functional) | **fixed** | Config-file `basetenKey` was dead code — never worked |
| A1–A4 | Low/Info | **fixed** | WAV parser: 55,000× empty-chunk amplification, unchecked PCM format/channels, OOB fmt reads |
| A-F1 composite | — | accepted | Transcript returned to any session-bus caller (same trust boundary as A-F1) |
| EXT-02 | Low | **fixed** | Unquoted paths break unit/launcher when repo path contains spaces |
| D-4/D-5 | Info | accepted | Unverified JWT exp (local-file trust), plaintext token at rest 0600 |
| C13/C9/C8/C4 | Low | open | Tiered Ctrl+V reports success unverified; no focus pinning; control-char keysym fallback; PATH re-resolution |
| C6/C10/C1 | — | verified clean | No modifier-chord synthesis from text; no shell/argv injection anywhere |
| C1 (TLS) | — | verified clean | No TLS weakening: default roots, hostname verification, no insecure options |

## The trust model (what this tool assumes)

Everything below the cloud is **same-user trust**: the session bus, `~/.config`, the X server, uinput. A same-UID process can already read the token file and type directly — no D-Bus hardening changes that. The design decisions that matter:

- **The one boundary that crosses users is the cloud.** Remediation B1/B2 ensures cloud-controlled text can only ever be printable characters: it cannot synthesize Return/Tab/Escape, cannot reorder visible text (bidi), cannot be flag-parsed, and cannot exceed 8 KiB. This is stronger than the official app's posture.
- **Session-bus exposure is documented, not "fixed"** — restricting callers to gnome-shell's PID would be security theater against a same-UID attacker and would break the CLI's own `gdbus` diagnostics.
- **Credentials:** the Baseten key is never shipped (user-supplied via env/config), TLS is verified by default, and the `WISPR_GRPC_HOST` escape hatch refuses to forward credentials.

## Verification evidence

Every fixed finding maps to a source change in `bf59eb1` with the audit ID in its comment, plus regression tests: 133/133 pass (unit + private-bus integration + Xvfb X11). Clean-slate checks executed during the audit: `node --test test/dbus.test.js` 16/16 (private bus, fake daemon), `test/config.test.js` 11/11 isolated, WAV parser probes (1.3M-chunk amplification reproduced before the fix), prototype-swap probe (reproduced, no gadget), lockfile integrity count (155/155 sha512).

## Residual / accepted risks

- Same-user processes can drive dictation, read the transcript from the reply, and know token expiry (A-F1 composite) — the session-bus norm.
- Tier-1/tier-2 synthesized Ctrl+V on exotic compositors reports success without verification (C13) — surfaced in logs as unverified.
- No focus-window pinning during the 25 s transcription window (C9).
- Binaries (`ydotool`, `wtype`, `arecord`, `notify-send`, `node` in wispr-app.sh) resolve from the inherited PATH (C4) — PATH control is same-user trust.
- Official-app parity unknown for transcript logging (no source access); we log char counts only.

*Machine-readable ledger: `coverage-ledger.json` (15 units, validator PASS). Raw recon/hunter/verifier outputs retained in the audit run directory.*
