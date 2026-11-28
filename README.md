# Unofficial Wispr Flow for Linux

Push-to-talk voice dictation on Linux that works **anywhere your cursor is** —
any app, any input field. Hold nothing, click nothing: press the hotkey, speak,
press again, and your words appear as if typed. Built as a clean-room
reimplementation of the Wispr Flow desktop app's wire protocol (no Wispr code
reused), pairing a small Node daemon with a GNOME Shell extension.

Not affiliated with, endorsed by, or supported by Wispr Flow. See
[Legal](#legal).

[![security audit](https://img.shields.io/badge/security-audited-report-blue)](security-audit/REPORT.md)

## What you get

- **Global push-to-talk** — Ctrl+Alt+Space (rebindable) in every app
- **Recording pill** with a live audio waveform, bottom-center of the screen
- **Panel indicator** with status, logs, token info, one-click restart
- **Settings GUI** — hotkey rebinding, pill position/visibility, diagnostics
- Works on X11 and GNOME-Wayland (45–49)

## Requirements

- Linux (tested on Ubuntu + GNOME) with a working microphone
- Node.js ≥ 18
- GNOME Shell 45–49 (for the extension; the daemon alone works on plain X11)
- On Wayland: `ydotool` for text typing (see below)
- A Wispr Flow account (free tier works)

## Install (10 minutes)

### 1. Get the app + dependencies

```bash
git clone https://github.com/MELTzx/wispr-flow-linux-cleanroom.git
cd wispr-flow-linux-cleanroom
npm ci
```

### 2. Log in to your Wispr Flow account

```bash
node src/cli.js login
```

Opens a device-code flow: it prints a URL, you approve in the browser with your
Wispr Flow account, done. Credentials are stored locally at
`~/.config/wispr-cleanroom/auth.json` (mode 0600) and never leave your machine
except to Wispr's own endpoints.

### 3. Add your Baseten key (required once)

Transcription runs on Baseten's inference endpoint, which expects a static
API key that the official desktop app embeds in its bundle. This project does
not ship third-party credentials — extract yours from your own copy of the
official app (the string sent as `baseten-authorization`), then:

```bash
mkdir -p ~/.config/wispr-cleanroom
# pick ONE:
echo '{ "basetenKey": "<your key>" }' > ~/.config/wispr-cleanroom/config.json
# or: export WISPR_BASETEN_KEY="<your key>" in your shell profile
```

Optional smoke test (records 3 s from your mic, transcribes, prints text):

```bash
node src/cli.js probe
```

### 4. Install the GNOME extension (Wayland)

```bash
cd extension && ./install.sh
```

Log out and back in, then enable it:

```bash
gnome-extensions enable wispr-cleanroom@bravix
```

On X11 you can skip the extension and run the daemon directly (it grabs the
hotkey itself).

### 5. Make the daemon auto-start

```bash
./scripts/install-desktop.sh --now
```

Installs a systemd **user** unit (starts at login, no root) and a "Wispr Flow"
launcher for GNOME app search.

## Use it

Press **Ctrl+Alt+Space**, speak, press **Ctrl+Alt+Space** again. Your words
are typed at the cursor. The pill shows the waveform while recording and spins
while transcribing.

Rebind the hotkey: Extensions app → Wispr Cleanroom Dictation → ⚙️ →
*Dictation shortcut* → Change… (GNOME reserves Alt+Space for the window menu —
free it first via Settings → Keyboard → View and Customize Shortcuts →
Windows → *Activate window menu* → disable, if you want Alt+Space).

Everything is also available from the panel indicator: status, recent logs,
token info, restart daemon, open settings.

## ydotool on Wayland (one-time setup)

Text typing on Wayland needs `ydotool`, which needs its daemon running:

```bash
sudo apt install ydotool
printf '[Unit]\nDescription=ydotoold\n[Service]\nExecStart=/usr/bin/ydotoold\nRestart=always\n[Install]\nWantedBy=multi-user.target\n' | sudo tee /etc/systemd/system/ydotoold.service
sudo systemctl daemon-reload && sudo systemctl enable --now ydotoold
```

No ydotoold? The extension falls back to clipboard + Ctrl+V automatically.

## Settings

All in the GUI (Extensions app → ⚙️). The underlying keys:

| Key | Default | What it does |
|---|---|---|
| `toggle-dictation` | `['<Primary><Alt>space']` | Global hotkey |
| `show-pill` | `true` | Show the recording pill |
| `pill-position` | `bottom-center` | `bottom-center` or `top-center` |

Daemon config lives at `~/.config/wispr-cleanroom/config.json` — see
`node src/cli.js --help` for keys like `hotkey_mode` (toggle vs hold),
`max_rec_seconds`, `notify`, `log_transcript`.

## Troubleshooting

**Nothing happens on the hotkey** — is the daemon running?
`systemctl --user status wispr-cleanroom` (or the panel indicator → Restart).
Still nothing? Check focus is on a text field and the hotkey isn't taken by
another app: `journalctl --user -b /usr/bin/gnome-shell | grep wispr` and
`journalctl --user -u wispr-cleanroom --since "10 min ago"`.

**Transcription fails / asks to re-login** — tokens expire; run
`node src/cli.js login` again, or use the panel indicator's *Renew now*.

**`no Baseten API key` error** — step 3 above wasn't done (or the key is
wrong); the daemon refuses to dial the cloud without it.

**Text appears but mangled on Ubuntu's ydotool 0.1.8** — known quirk, handled
automatically; if it persists the extension falls back to clipboard paste.

**Tests** (developers): `npm test` — 133 tests, no network needed.

## Security

Independently audited with the
[Cloudflare security-audit-skill](https://github.com/cloudflare/security-audit-skill)
method (recon → hunt → adversarial validation): see
[`security-audit/REPORT.md`](security-audit/REPORT.md). In short: transcripts
are sanitized before they can become keystrokes, no credentials ship with the
repo, the D-Bus surface is documented and unauthenticated-by-design (session
bus = same user), and TLS is verified by default.

## Legal

Clean-room reimplementation for interoperability and personal use: no Wispr
Flow binaries, code, or assets; only the wire-level contract (documented in
`protocol-spec.md` and `proto/flow_api.proto`) observed from the publicly
distributed bundle. Uses your own account credentials and your own extracted
Baseten key. Running it consumes your account's quota and may be contrary to
the provider's terms of service — you are responsible for how you use it.
MIT license (see `LICENSE`). Takedown requests from Wispr Flow or Baseten will
be honored.
