# wispr-flow-cleanroom

A clean-room Linux client for the Wispr Flow cloud dictation protocol:
a push-to-talk daemon plus a GNOME Shell extension with a global hotkey and a
floating recording pill with a live waveform. Built from static analysis of the
publicly distributed Windows bundle (v1.6.1337); **no Wispr Flow code is reused
or redistributed** — the protocol is reimplemented from the wire contract alone.

Not affiliated with, endorsed by, or supported by Wispr Flow. See
[Legal & provenance](#legal--provenance).

## Requirements

- Linux with a working microphone (`arecord`)
- Node.js >= 18
- X11: nothing else. Wayland/GNOME: GNOME Shell 45–49, `ydotool` (or `wtype`)
  for text injection
- Your own Wispr Flow account, and your own copy of the Baseten static API key
  extracted from the official bundle (see [Baseten key](#baseten-key)) — this
  repository deliberately ships no credentials

## Quick start

```bash
npm install
node src/cli.js login          # device-code flow, prints a URL + code
# add "basetenKey" to ~/.config/wispr-cleanroom/config.json (see below)
node src/cli.js probe          # optional: verify mic + cloud round trip

# X11:
node src/cli.js daemon
# Wayland/GNOME: install the extension, then run the daemon
cd extension && ./install.sh   # then log out and back in
gnome-extensions enable wispr-cleanroom@bravix
node src/cli.js daemon
```

Press `Ctrl+Alt+Space`, speak, press again — your words appear at the cursor.

## Baseten key

The cloud endpoint authenticates with a static Baseten `Api-Key` header that the
official desktop app embeds in its bundle. This repository does **not** publish
that key. Extract it from your own copy of the bundle (it is the string passed
as `baseten-authorization`), then supply it in one of two ways:

```bash
export WISPR_BASETEN_KEY="<your extracted key>"
```
or in `~/.config/wispr-cleanroom/config.json`:
```json
{ "basetenKey": "<your extracted key>" }
```

Missing key → the client fails fast with an explicit message; it never silently
drops the header.

## Security

An independent security audit of this codebase was run with the
[Cloudflare security-audit-skill](https://github.com/cloudflare/security-audit-skill)
method (reconnaissance → hunting → adversarial validation). Report:
[`security-audit/REPORT.md`](security-audit/REPORT.md). Findings are disclosed
there with severity, evidence and remediation status.

## Legal & provenance

This is a clean-room reimplementation for interoperability and personal use. It:

- contains no Wispr Flow binaries, code, or assets;
- documents only the wire-level contract observed from the publicly distributed
  bundle, in `protocol-spec.md` and `proto/flow_api.proto`;
- uses your account's own credentials and your own extracted API key;
- is provided as-is, without warranty, under the MIT license (see `LICENSE`).

Running it consumes your own account's quota and may be contrary to the
provider's terms of service. You are responsible for how you use it. If
Wispr Flow or Baseten object to this project, the maintainers will comply with
takedown requests.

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

### M3 — Wayland support via GNOME Shell extension (built + tested server-side; on-box verify pending)
- [x] Daemon toggle semantics: `createDaemon().toggle()` — idle→recording /
      recording→done+transcript; X11 hold-mode untouched
- [x] Session D-Bus service `dev.bravix.WisprCleanroom`: `ToggleDictation()`,
      `Status` property, `Fail` signal, `.Relogin` error (live-verified against
      a private dbus-daemon with gdbus introspect/call/Get)
- [x] GNOME Shell extension (45–49): addKeybinding hotkey (own gschema,
      default Ctrl+Alt+Space), makeProxyWrapper D-Bus client, clipboard +
      synthetic Ctrl+V paste with 150 ms restore; prefs shortcut chooser
- [x] install.sh (user-level, compiles schema) + README Wayland section +
      on-box checklist
- [x] ydotool/wtype fallback kept for non-GNOME Wayland; ydotoold socket
      detection added
- [ ] First-run verification on the real GNOME-Wayland box (checklist in README)

### M5 — recording pill with live waveform (built + tested server-side; on-box verify pending)
- [x] Audio level tap: peak (int16 max |sample| / 32768) per 50 ms of incoming
      PCM, emitted as `source.on('level', v)` (ArecordSource live +
      FileSource; `realtime:file:` source paces a file at capture rate)
- [x] D-Bus: `StateChanged(s)` on every mode transition (recording /
      transcribing / idle) + `Level(d)` at ~20 Hz max while recording
      (throttled service-side; payload is one double)
- [x] GNOME Shell extension pill: ~180×44 dark translucent St.Bin at the
      bottom-center of the primary monitor (48 px margin), added via
      `addChrome(..., {affectsInputRegion: false})` + `reactive: false` —
      pointer events pass through, never steals focus. Red pulsing dot while
      recording, amber while transcribing, fade-out on idle.
- [x] Waveform: St.DrawingArea 120×28, 24 vertical bars from the rolling
      Level history, soft blue→violet by height, repaint throttled to ~30 fps
- [x] gschema escape hatches: `show-pill` (b, default true), `pill-position`
      (enum bottom-center/top-center); prefs UI toggle + combo
- [x] 117 tests green (audio tap, D-Bus signals on mock + private bus, real
      daemon child emitting StateChanged/Level, schema compile + defaults)
- [ ] On-box visual verification (checklist in the Recording pill section)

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
# → "ready on X11 session … — press to start, press again to transcribe"
# Press Ctrl+Alt+Space to start, speak, press again to transcribe at your cursor.
# (legacy press-and-hold: set "hotkey_mode": "hold" in the config)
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

### Autostart & app launcher

One command wires up both login autostart and the Super-key app entry
(idempotent — safe to re-run, also after moving the repo):

```bash
./scripts/install-desktop.sh          # install + enable at login
./scripts/install-desktop.sh --now    # same, and start the daemon immediately
./scripts/install-desktop.sh -u       # uninstall (disable + remove files)
```

It installs, all user-level (no root):

1. **Autostart** — renders `wispr-cleanroom.service` with this checkout's
   absolute `WorkingDirectory`/`ExecStart` into `~/.config/systemd/user/`,
   then `daemon-reload` + `systemctl --user enable`. The unit binds to
   `graphical-session.target`, so the daemon starts at each login.
2. **Icon** — `assets/icon.svg` (mic glyph) →
   `~/.local/share/icons/hicolor/scalable/apps/wispr-cleanroom.svg`.
3. **Launcher** — `~/.local/share/applications/wispr-cleanroom.desktop`
   (Name=*Wispr Flow*, `Terminal=false`, `Exec=<repo>/scripts/wispr-app.sh`,
   Keywords include `wisprflow`). Press **Super, type `wisprflow`, click**.
   `update-desktop-database` runs when present (best-effort).

**What the launcher does** (`scripts/wispr-app.sh`): daemon already running →
notification "Wispr Flow already running"; otherwise `systemctl --user start`
+ "Wispr Flow started — press the hotkey to dictate". Without a systemd user
session (or if the start fails) it falls back to `nohup node src/cli.js daemon`
logging to `~/.cache/wispr-cleanroom/daemon.log`. On Wayland it also checks
`gnome-extensions show wispr-cleanroom@bravix` and hints the enable command
when the extension is off.

**X11 vs Wayland:**
- **X11** — autostart alone is enough: the daemon grabs the hotkey itself
  (XGrabKey) and injects text via XTEST.
- **Wayland (GNOME)** — the daemon alone is *not* enough: hotkey + injection
  live in the GNOME Shell extension. Install (`cd extension && ./install.sh`)
  and **enable it** (`gnome-extensions enable wispr-cleanroom@bravix`), then
  re-login. The launcher warns if it's missing/disabled.

**Change / disable / inspect:**

```bash
systemctl --user disable wispr-cleanroom   # stop autostarting at login
systemctl --user disable --now wispr-cleanroom   # ...and stop it now
journalctl --user -u wispr-cleanroom -f    # daemon logs (status lines)
~/.cache/wispr-cleanroom/daemon.log        # logs (nohup fallback only)
```

*Verify-on-box (needs a real login session; unit-tested here only against
stubbed `systemctl`/`gnome-extensions` and a fake `$HOME`):*
1. `./scripts/install-desktop.sh --now` → `systemctl --user status wispr-cleanroom` shows active; re-login → starts on its own.
2. Super → type `wisprflow` → the mic icon appears → click → "Wispr Flow started" notification; clicking again says "already running".
3. Icon visible in the app grid / search (hicolor cache: log out/in or `gtk-update-icon-cache` if stale).
4. On Wayland with the extension disabled, the launcher's hint notification appears.


**Config** — `~/.config/wispr-cleanroom/config.json` (auto-created):
```json
{
  "hotkey": "ctrl+alt+space",
  "hotkey_mode": "toggle",
  "backend": "auto",
  "audio": { "source": "auto" },
  "notify": true,
  "inject_newline": false,
  "max_rec_seconds": 60
}
```
- `hotkey`: `mod+<key>` = Ctrl+Alt (GNOME-safe); f1..f12, letters, digits, named keys
- `hotkey_mode`: `"toggle"` (default — press to start, press again to transcribe) or `"hold"` (legacy press-and-hold: release commits); X11 only, the Wayland path always toggles
- `audio.source`: `"auto"` (default arecord), `"arecord:hw:1,0"` (explicit ALSA device), or `"file:/path.pcm"` (offline/testing — 16 kHz s16le mono raw or WAV)
- `max_rec_seconds`: 1..600; over-long hold/recording auto-commits

**Offline smoke test** (no mic, no network):
```bash
node src/cli.js daemon --source file:test/fixtures/utterance.pcm
# then hold/release the hotkey; it "records" the file contents, skips cloud
# only if no token… (token check happens first; use a real token + you'll
# spend one transcription)
```

**Tests:**
```bash
npm run test:unit         # 75 tests, no display/network needed
npm run test:integration  # spins its own Xvfb; needs xvfb installed
npm test                  # everything incl. wire selftest
```

### Wayland caveats
- **M3**: GNOME-Wayland is now supported via the bundled GNOME Shell
  extension (`extension/` + `install.sh`) — see the M3 section above.
  The daemon auto-detects `XDG_SESSION_TYPE=wayland` and switches to
  D-Bus/toggle mode (no X11 grab; injection handled by the extension).
- On non-GNOME Wayland the global *hotkey* still has no owner (compositor
  protocol limitation); the daemon can still be driven via D-Bus, and text
  *injection* is implemented via `ydotool` (preferred; needs
  `sudo systemctl enable --now ydotool`) or `wtype` (wlroots-only).
  Without either, `inject()` fails with the exact apt-get lines to run.
- Wayland injection is exercised via `src/inject.js` unit selector tests
  only (no compositor in CI); the extension's Clutter paste path is
  verify-on-box.

### Known limitations (M2)
- No partial/hypothesis display while recording — transcript appears once,
  after release (server sends raw states; we wait for the formatter).
- Single utterance at a time; a second press during transcription is ignored.
- `max_rec_seconds` auto-commits mid-recording (default 60 s).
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

## M3 — Wayland support (GNOME Shell extension; built + unit/integration-tested, on-box verify pending)

X11 and Wayland now share toggle semantics: press to start, press again to
transcribe (`"hotkey_mode": "toggle"` is the default; X11 can opt back into
legacy press-and-hold with `"hotkey_mode": "hold"`).
On **GNOME-Wayland** the hotkey grab and text injection move into a small
GNOME Shell extension; the daemon serves a session D-Bus interface:

- **Hotkey**: `Main.wm.addKeybinding('toggle-dictation', …)` with the
  extension's own gschema — default `<Primary><Alt>space`, changeable in
  extension prefs (shortcut chooser; a `gsettings` one-liner also works).
- **Semantics**: press = toggle (idle→recording / recording→done). The daemon
  returns the transcript in the D-Bus reply; the extension pastes it via
  `St.Clipboard` + synthetic Ctrl+V (clipboard-indicator pattern), restoring
  the previous clipboard text ~150 ms later.
- **D-Bus** (owned by the daemon): name `dev.bravix.WisprCleanroom`,
  path `/dev/bravix/WisprCleanroom`, method `ToggleDictation() → (s status, s text)`,
  read-only property `Status`, signals `Fail(s)`, `StateChanged(s)` and
  `Level(d)` (see *Recording pill* below); auth failures come back as
  `dev.bravix.WisprCleanroom.Relogin` so the extension can nag about re-login.
- **Injection ownership**: in Wayland mode the daemon's `injectApi` is a noop
  (the extension owns injection) — prevents double-pasting. `ydotool`/`wtype`
  stay available for non-GNOME Wayland via `src/inject.js` (CLI paths).

### On-box first-run checklist (Ubuntu + GNOME-Wayland)

1. Confirm session type: `echo $XDG_SESSION_TYPE` → must print `wayland`.
2. Build/verify the daemon side (from the repo root):
   ```bash
   npm install && npm test        # 117 tests incl. private-bus D-Bus integration
   node src/cli.js login          # if no token yet
   ```
3. Install the extension:
   ```bash
   sudo apt install -y libglib2.0-bin              # glib-compile-schemas
   cd extension && ./install.sh
   ```
4. Log out and back in (Wayland can't hot-reload the shell; `Alt-F2 r` is X11-only).
5. Enable the extension: `gnome-extensions enable wispr-cleanroom@bravix`
   (or the Extensions app; `sudo apt install gnome-shell-extension-manager` if absent).
6. Start the daemon (foreground first):
   ```bash
   node src/cli.js daemon
   # expect: "wispr-cleanroom daemon (Wayland/D-Bus mode) — name dev.bravix.WisprCleanroom …"
   ```
7. Verify the D-Bus surface (separate terminal):
   ```bash
   gdbus introspect --session --dest dev.bravix.WisprCleanroom \
     --object-path /dev/bravix/WisprCleanroom
   gdbus call --session --dest dev.bravix.WisprCleanroom \
     --object-path /dev/bravix/WisprCleanroom \
     --method dev.bravix.WisprCleanroom.ToggleDictation
   # → ('recording', ''); call again → ('done', '<transcript or empty>')
   ```
8. Test the hotkey (Ctrl+Alt+Space) in a text field: press → speak → press →
   transcript pastes at the cursor, clipboard restored.
9. Check logs if anything misbehaves:
   ```bash
   journalctl --user -u wispr-cleanroom -f                       # daemon
   journalctl --user -f /usr/bin/gnome-shell | grep wispr-cleanroom  # extension
   ```
10. Optional persistent service: same `wispr-cleanroom.service` as X11
    (`systemctl --user enable --now wispr-cleanroom`); the unit works
    unchanged — Wayland mode needs no DISPLAY, only the session bus.

### Verify-on-box (cannot be tested on the build server)

- Exact Clutter key-event synthesis for Ctrl+V (`ev.key.keyval = Clutter.KEY_v`
  + `stage.event()`) — implemented in tiers (struct fields → setters →
  ydotool → clipboard-only + notification) with logging at each tier; check
  `journalctl --user -f | grep wispr-cleanroom` for which tier fired.
- Clipboard restore timing (150 ms) on real GNOME — bump if pastes race.
- `addKeybinding` conflicts with any existing Ctrl+Alt+Space binding —
  GNOME shows "shortcut already in use" in prefs; pick another combo.
- Extension on GNOME 47–49 (developed against 45/46 API docs; metadata
  claims 45–49, all APIs used are long-stable).
- PipeWire screen-audio or flatpak portal quirks don't apply; arecord on
  pipewire-alsa works (alsa plugin present by default on Ubuntu 22.04+).

## M6 — Auth resilience (token auto-refresh + bus-restart reconnect)

Two failure modes that used to kill dictation are now self-healing.

**1. Token auto-refresh.** The daemon no longer dies when the Wispr access
token nears its expiry. Renewal is **silent and browserless**: we re-use the
official client's own `completeDeviceCodeWithToken` route — `POST
https://api.wisprflow.ai/device/complete` with `Authorization:
<access_token>` and a fresh random `device_code` + the current token pair,
then read the pair back via `/device/poll`. Live-verified 23 Nov 2026: the
server blesses the code and returns a usable pair (currently the same pair,
no rotation — we persist whatever it returns).

- Proactive: every 6 h the daemon checks the JWT; inside **24 h of expiry**
  it renews (token file rewritten at 0600; the per-utterance `loadToken()`
  picks the new token up immediately).
- Reactive: if an utterance still hits an expired token, the daemon tries
  one silent renewal **before** surfacing the `Relogin` D-Bus error.
- Interactive browser login now only happens when there is no token at all,
  or renewal is refused by the server while the token is already expired
  (`ensureToken(force)` remains available programmatically). Renewal failures
  back off for 60 s and concurrent renewals share one in-flight attempt.
- No token material is ever logged — logs say "renewed"/"refused (HTTP N)".

**2. Bus-restart reconnect.** If the session bus dies or restarts (GNOME
session quirks, `dbus` upgrades), the daemon used to hold a dead connection
forever. `startDbusService()` now detects loss two ways and self-heals:

- immediate: the connection's `error` event (fires on any write to the dead
  stream), and
- a **health poll** (`org.freedesktop.DBus.GetId` round-trip, 60 s default)
  because an idle daemon never writes and dbus-next swallows clean EOF —
  this is what catches a silently killed bus.

On detection it retries `connect + export + requestName` with exponential
backoff (2 s → 30 s cap) until the bus returns, then re-owns
`dev.bravix.WisprCleanroom`. `svc.iface`/`svc.bus` are **live getters**, so
the daemon's signal emitters (pill StateChanged/Level/Fail) automatically
flow to the new connection — no re-wiring, no daemon restart. The extension
re-syncs on the name appearing (existing M3 behavior).

Tests: `test/auth-renew.test.js` (10, mocked network), 
`test/dbus-reconnect.test.js` (1, real private bus killed & restarted).

## M7 — GUI control surface (panel indicator + prefs diagnostics)

No terminal needed for day-to-day operation.

**Panel indicator** (top bar, right side): a mic icon with a status dot —
gray = daemon not running, blue = idle, red = recording, amber =
transcribing. Click for the menu:

- Daemon state line (live, from the D-Bus name watch + `StateChanged`)
- Token line (fetched each time the menu opens: state, expiry date, account)
- **Toggle dictation** — same as the hotkey
- **Renew login token** — fires the M6 silent renewal from the GUI; result
  comes back as a notification (`renewed` / `still fresh` / `failed: …`)
- **Preferences…** — opens the extension prefs (below)
- **Restart daemon** — `systemctl --user restart wispr-cleanroom` (notifies
  on success/failure; unit must be installed via `scripts/install-desktop.sh`)
- **View logs** — opens a terminal on `journalctl --user -u wispr-cleanroom -f`

**Preferences diagnostics** (Extensions → Wispr Cleanroom Dictation → ⚙️):
live Daemon row (running / not running, refreshes every 10 s while open) and
a Login-token row showing state + expiry + account, with a **Renew now**
button wired to the same daemon path as the menu item. Existing rows:
hotkey chooser (press a combo to rebind, Backspace to clear) and pill
show/position.

**D-Bus surface additions** (M7): `RenewToken() -> (s)` returns
`renewed` | `not-needed` | `failed: <reason>`; `TokenInfo() -> (s)` returns
`ok|critical|expired <iso-expiry> <email>` or `none` — metadata only, never
token material. Old clients keep working; the daemon also exposes both to
`gdbus call` directly, e.g.:

```
gdbus call --session --dest dev.bravix.WisprCleanroom \
  --object-path /dev/bravix/WisprCleanroom \
  --method dev.bravix.WisprCleanroom.TokenInfo
```

Tests: interface members + mock-bus behavior + private-bus gdbus integration
(`test/dbus.test.js`), ESM parse for the extended extension/prefs
(`test/extension.test.js`).

## M5 — Recording pill

While recording, the GNOME Shell extension shows a small always-on-top pill
with a **live waveform** of what the microphone hears — the "it's listening"
affordance the Windows/macOS clients have. Works on GNOME Wayland **and**
GNOME on X11 (it's a Shell chrome actor, not a window).

**What it shows**

- **Recording** — pill slides/fades in at the bottom-center of the primary
  monitor (48 px margin): a red pulsing dot + a 24-bar waveform (120×28)
  driven by the daemon's audio level tap (peak per 50 ms → `Level` D-Bus
  signal at ~20 Hz; repaint throttled to ~30 fps). Bars use a soft
  blue→violet gradient by height.
- **Transcribing** — dot turns amber with a slow pulse; the bars freeze
  (last levels stay up).
- **Idle** — pill fades out and removes itself (after the transcript pastes).

The pill is **non-reactive**: added via `Main.layoutManager.addChrome` with
`affectsInputRegion: false` and `reactive: false`, so pointer events pass
through to whatever is underneath — it never steals focus or clicks. It also
shows above fullscreen windows (`trackFullscreen: true`).

**D-Bus surface** (session bus, same name as the daemon):

```
dev.bravix.WisprCleanroom.StateChanged (s: 'recording'|'transcribing'|'idle')
dev.bravix.WisprCleanroom.Level       (d: 0..1, ~20 Hz while recording)
```

`StateChanged` fires on every daemon mode transition (including idle after
inject); `Level` carries one double and is throttled to ~20 Hz service-side —
with no subscriber the bus daemon just drops it, so it's cheap.

**Settings (escape hatches)**

```bash
# hide the pill entirely
gsettings set org.gnome.shell.extensions.wisprcleanroom show-pill false

# move it to the top-center (useful with a bottom dock/panel)
gsettings set org.gnome.shell.extensions.wisprcleanroom pill-position 'top-center'

# inspect current values
gsettings get org.gnome.shell.extensions.wisprcleanroom show-pill
gsettings get org.gnome.shell.extensions.wisprcleanroom pill-position
```

Both keys are also in the extension's prefs dialog. Defaults: `show-pill`
true, `pill-position` 'bottom-center'.

**Offline smoke test** (no mic needed — paced file source):

```bash
node src/cli.js daemon --source realtime:file:test/fixtures/utterance.pcm
# toggle via the hotkey; the pill shows a waveform from the file contents
```

**Verify-on-box** (needs a real GNOME session; server-side tests cover the
D-Bus plumbing and schema only):

1. Waveform moves: start dictation, speak — bars rise/fall with your voice;
   silence collapses them near the bottom.
2. Pointer pass-through: hover/click where the pill sits — the click must
   hit the window underneath (e.g. a terminal), pill must not take focus.
   Also drag a selection rectangle through it.
3. Position keys: flip `pill-position` to `top-center` while recording —
   the pill must move live (no re-enable needed). Flip `show-pill` false
   mid-recording — it disappears; true — it comes back.
4. State transitions: press → red pulse + moving bars; press again → amber
   pulse, bars frozen; transcript pastes → pill fades out.
5. Fullscreen: with a fullscreen app focused, the pill still shows
   (`trackFullscreen`) and still passes clicks through.
6. Log check if misbehaving:
   `journalctl --user -f /usr/bin/gnome-shell | grep wispr-cleanroom`.

**API note (drawing)**: the waveform uses `St.DrawingArea` + its `repaint`
signal with a `Cairo.Context` from `area.get_context()` — the canonical
GNOME 45+ pattern (St.DrawingArea subclasses Clutter.Actor with a Cairo
content; unchanged in 46–49). Cairo enum values are passed numerically
(`CLEAR`=0, `OVER`=2) to stay GJS-version-proof; the context is disposed
with `cr.$dispose()`. If a future GNOME (50+) drops St.DrawingArea, the
fallback is a `Clutter.Canvas` on a plain `Clutter.Actor` (vfunc `draw`) —
not needed for the claimed 45–49 range.

## Layout

- `proto/flow_api.proto` — hand-transcribed wire schema (the crown jewel)
- `src/auth.js` — device-code login + token store (`~/.config/wispr-cleanroom/auth.json`, 0600)
- `src/client.js` — TranscribeSession (gRPC bidi), WAV chunker, handshake probe
- `src/hotkey.js` — hotkey grammar: parse/canonicalize/match (pure)
- `src/config.js` — daemon config load/validate/defaults
- `src/x11helper.js` — X11 child proc: XGrabKey hotkey + XTEST typing (JSON-lines stdio)
- `src/audio.js` — arecord/file audio sources, 500 ms chunker + 50 ms level tap (M5 pill)
- `src/inject.js` — backend selector (x11 / ydotool / wtype) + typed injection + `isWaylandSession()`
- `src/status.js` — console + notify-send status
- `src/daemon.js` — push-to-talk state machine; `createDaemon()` DI for tests; Wayland/D-Bus wiring
- `src/dbus.js` — session D-Bus service (`dev.bravix.WisprCleanroom`; StateChanged/Level signals)
- `src/cli.js` — CLI entry
- `extension/` — GNOME Shell extension (hotkey + clipboard/Ctrl+V injection + recording pill) + `install.sh`
- `scripts/install-desktop.sh` — idempotent desktop integration (autostart + icon + .desktop launcher)
- `scripts/wispr-app.sh` — app launcher Exec target (start/already-running + nohup fallback + Wayland extension hint)
- `assets/icon.svg` — mic glyph installed as the `wispr-cleanroom` hicolor icon
- `test/*.test.js` — unit tests (node:test, no deps) + `integration.x11.test.js` (own Xvfb) + `dbus.test.js` (real private bus)
- `wispr-cleanroom.service` — systemd --user unit
- `extracted/flow-api-schema.json` — parsed field tables from the bundle
- `tools/` — extraction scripts (repeatable against a fresh asar)
- `protocol-spec.md` — full protocol documentation (v2)
