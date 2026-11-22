# wispr-flow-cleanroom

Clean-room Linux terminal client + push-to-talk daemon for the Wispr Flow
cloud dictation protocol. Built from static extraction of the genuine Windows
bundle v1.6.1337 — no Wispr code reused. **Bravix internal; not for
distribution.**

## Status (22 Nov 2026)

### M1 — protocol client (complete, live-verified)
- [x] Full `flow_api.v1` schema extracted (35 messages, 13 enums) → `proto/flow_api.proto`
- [x] Auth flow reconstructed: device-code via `https://api.wisprflow.ai/device/poll`
- [x] gRPC metadata + channel options extracted verbatim
- [x] End-to-end transcription confirmed against `inference.wisprflow.com`
  with a real account (init → payload → commit → formatted transcript)

### M2 — push-to-talk daemon (complete; live mic + hotkey verified on Xvfb)
- [x] Hotkey parser (`ctrl+alt+space`, `mod+space`, f-keys, named keys)
- [x] Config at `~/.config/wispr-cleanroom/config.json` with validation
- [x] X11 helper: XGrabKey global hotkey + XTEST typing (one connection, JSON-lines stdio)
- [x] Audio: arecord s16le/16k/mono in 500 ms chunks (+ `file:` source for tests)
- [x] Injection: X11/XTEST primary; Wayland via ydotool→wtype with install hints
- [x] Status lines + optional notify-send (suppressible via `notify:false`)
- [x] Daemon: press=record, release=commit→transcribe→inject; `max_rec_seconds` cap;
      expired token / UNAUTHENTICATED → `re-login required: node src/cli.js login`, exit 0
- [x] 57 unit tests + Xvfb integration test (typing round-trip into a
      keyboard-grabbed receiver + XTEST-synthesized hotkey press/release)
- [x] systemd --user unit (`wispr-cleanroom.service`)

## M2 install & run — Ubuntu + GNOME (X11)

**Prereqs** (one-time):
```bash
sudo apt install -y alsa-utils xvfb   # arecord for capture; xvfb only for tests
sudo apt install -y libnotify-bin     # optional: notify-send status popups
node --version                        # needs >= 18 (fetch, node:test)
```

**Setup:**
```bash
cd <repo>
npm install
node src/cli.js selftest              # wire-level sanity (offline)
node src/cli.js login                 # device-code login; approve in browser
node src/cli.js whoami                # shows token claims (no account emails logged)
```

**Important — X11 vs Wayland:** the *global hotkey* requires an X11 session.
On Ubuntu 22.04/24.04 GNOME defaults to Wayland; pick **"Ubuntu on Xorg"** on
the login screen (gear icon) before using the daemon. Verify with:
`echo $XDG_SESSION_TYPE` → must print `x11`.

**Run in the foreground:**
```bash
node src/cli.js daemon
# → "ready on X11 session … — hold the hotkey, speak, release to transcribe"
# Hold Ctrl+Alt+Space, speak, release. Transcript is typed at your cursor.
```

**Run as a systemd --user service:**
```bash
# 1. edit WorkingDirectory in wispr-cleanroom.service to point at this repo
#    (or: sudo? no — user unit; no root needed)
mkdir -p ~/.config/systemd/user
cp wispr-cleanroom.service ~/.config/systemd/user/
systemctl --user daemon-reload
# The unit needs the graphical session env. Under GNOME:
systemctl --user enable --now wispr-cleanroom.service
journalctl --user -u wispr-cleanroom -f        # watch it live
```
If the service starts before DISPLAY exists it exits with "not inside a
graphical session" — enable `loginctl enable-linger` is NOT enough on some
setups; simplest reliable path is running the foreground command from a
terminal inside the session.

**Config** — `~/.config/wispr-cleanroom/config.json` (auto-created):
```json
{
  "hotkey": "ctrl+alt+space",
  "backend": "auto",
  "audio": { "source": "auto" },
  "notify": true,
  "inject_newline": false,
  "max_rec_seconds": 60
}
```
- `hotkey`: `mod+<key>` = Ctrl+Alt (GNOME-safe); f1..f12, letters, digits, named keys
- `audio.source`: `"auto"` (default arecord), `"arecord:hw:1,0"` (explicit ALSA device), or `"file:/path.pcm"` (offline/testing — 16 kHz s16le mono raw or WAV)
- `max_rec_seconds`: 1..600; over-long hold auto-commits

**Offline smoke test** (no mic, no network):
```bash
node src/cli.js daemon --source file:test/fixtures/utterance.pcm
# then hold/release the hotkey; it "records" the file contents, skips cloud
# only if no token… (token check happens first; use a real token + you'll
# spend one transcription)
```

**Tests:**
```bash
npm run test:unit         # 57 tests, no display/network needed
npm run test:integration  # spins its own Xvfb; needs xvfb installed
npm test                  # everything incl. wire selftest
```

### Wayland caveats
- Global hotkey **grabbing** is X11-only (XGrabKey). Under GNOME-Wayland the
  daemon refuses to start rather than silently failing; log in with Xorg.
- Text *injection* on Wayland is implemented via `ydotool` (preferred; needs
  `sudo systemctl enable --now ydotool`) or `wtype` (wlroots-only, not GNOME).
  Without either, `inject()` fails with the exact apt-get lines to run.
- The daemon is therefore X11-first; Wayland injection is exercised via
  `src/inject.js` unit selector tests only (no compositor in CI).

### Known limitations (M2)
- No partial/hypothesis display while recording — transcript appears once,
  after release (server sends raw states; we wait for the formatter).
- Single utterance at a time; a second press during transcription is ignored.
- `max_rec_seconds` auto-commits mid-hold (default 60 s).
- Auth failures print `re-login required` and exit 0 (deliberate: systemd
  shows it in the journal instead of restart-looping).
- Unicode beyond latin-1 is typed via the 0x01000000+ keysym convention and
  may be skipped on exotic layouts (an error event names the codepoint).
- XTEST typing injects real key events: if a modifier key is physically held
  when the transcript lands, output can be garbled — release keys first.

## Usage (M1 CLI)

```
npm install
node src/cli.js selftest              # local wire tests
node src/cli.js login                 # device-code login (browser)
node src/cli.js whoami                # cached token claims
node src/cli.js probe                 # handshake probe with real token
node src/cli.js transcribe file.wav   # 16 kHz mono WAV -> transcript
node src/cli.js mic                   # live arecord dictation, Ctrl+C to commit
node src/cli.js daemon                # push-to-talk daemon (M2)
```

## Layout

- `proto/flow_api.proto` — hand-transcribed wire schema (the crown jewel)
- `src/auth.js` — device-code login + token store (`~/.config/wispr-cleanroom/auth.json`, 0600)
- `src/client.js` — TranscribeSession (gRPC bidi), WAV chunker, handshake probe
- `src/hotkey.js` — hotkey grammar: parse/canonicalize/match (pure)
- `src/config.js` — daemon config load/validate/defaults
- `src/x11helper.js` — X11 child proc: XGrabKey hotkey + XTEST typing (JSON-lines stdio)
- `src/audio.js` — arecord/file audio sources, 500 ms chunker
- `src/inject.js` — backend selector (x11 / ydotool / wtype) + typed injection
- `src/status.js` — console + notify-send status
- `src/daemon.js` — push-to-talk state machine; `createDaemon()` DI for tests
- `src/cli.js` — CLI entry
- `test/*.test.js` — unit tests (node:test, no deps) + `integration.x11.test.js` (own Xvfb)
- `wispr-cleanroom.service` — systemd --user unit
- `extracted/flow-api-schema.json` — parsed field tables from the bundle
- `tools/` — extraction scripts (repeatable against a fresh asar)
- `protocol-spec.md` — full protocol documentation (v2)
