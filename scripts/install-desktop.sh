#!/usr/bin/env bash
# install-desktop.sh — idempotent desktop integration for wispr-cleanroom
# (Ubuntu + GNOME, user-level, no root).
#
#   ./scripts/install-desktop.sh           install/update everything, enabled at login
#   ./scripts/install-desktop.sh --now     same, and start the daemon right now
#   ./scripts/install-desktop.sh -u        uninstall (disable + remove files)
#
# What it does:
#   1. renders wispr-cleanroom.service with this repo's absolute path
#      (WorkingDirectory + ExecStart) into ~/.config/systemd/user/,
#      then daemon-reload + systemctl --user enable [--now]
#   2. installs assets/icon.svg as the hicolor 'wispr-cleanroom' icon
#   3. installs the Wispr Flow .desktop launcher (GNOME app search: "wisprflow")
#      with Exec= pointing at this repo's scripts/wispr-app.sh
#   4. update-desktop-database when available (best-effort)
#
# All steps are safe to re-run; unit exec-line changes only when the repo moves.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT="wispr-cleanroom.service"
ICON_NAME="wispr-cleanroom"
DESKTOP_NAME="wispr-cleanroom.desktop"

CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
ICON_DIR="$DATA_DIR/icons/hicolor/scalable/apps"
APPS_DIR="$DATA_DIR/applications"

say() { echo "[install-desktop] $*"; }

# ---------------------------------------------------------------- uninstall
if [[ "${1:-}" == "-u" || "${1:-}" == "--uninstall" ]]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now "$UNIT" 2>/dev/null || true
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  rm -f "$CONF_DIR/$UNIT" "$APPS_DIR/$DESKTOP_NAME" "$ICON_DIR/$ICON_NAME.svg"
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APPS_DIR" || true
  say "removed: $CONF_DIR/$UNIT, $APPS_DIR/$DESKTOP_NAME, $ICON_DIR/$ICON_NAME.svg"
  exit 0
fi

if [[ "${1:-}" != "" && "${1:-}" != "--now" ]]; then
  echo "usage: $0 [--now | -u]" >&2
  exit 2
fi

# ---------------------------------------------------------------- preflight
for f in "$UNIT" "assets/icon.svg" "scripts/wispr-app.sh"; do
  [[ -f "$REPO/$f" ]] || { echo "error: $REPO/$f missing — run from the repo" >&2; exit 1; }
done
NODE_BIN="$(command -v node || echo /usr/bin/node)"
[[ -x "$NODE_BIN" ]] || { echo "error: node not found" >&2; exit 1; }

# ------------------------------------------------------- 1. systemd --user
# Rewrite the unit with absolute paths so it runs regardless of where the
# template's %h placeholder pointed. Regen on every run → repo moves are picked up.
mkdir -p "$CONF_DIR"
# audit EXT-02: quote paths so repo locations with spaces render valid units
sed -e "s|^WorkingDirectory=.*$|WorkingDirectory=$REPO|" \
    -e "s|^ExecStart=.*$|ExecStart=$NODE_BIN \"$REPO\"/src/cli.js daemon|" \
    "$REPO/$UNIT" >"$CONF_DIR/$UNIT"
chmod 644 "$CONF_DIR/$UNIT"
say "unit: $CONF_DIR/$UNIT (WorkingDirectory=$REPO)"

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload
  if [[ "${1:-}" == "--now" ]]; then
    systemctl --user enable --now "$UNIT"
  else
    systemctl --user enable "$UNIT"
  fi
  say "systemd: enabled${1:+ and started} — logs: journalctl --user -u ${UNIT%.service}"
else
  say "systemctl not found — unit copied but not enabled; the app launcher will nohup-start the daemon instead"
fi

# ------------------------------------------------------------------ 2. icon
mkdir -p "$ICON_DIR"
cp "$REPO/assets/icon.svg" "$ICON_DIR/$ICON_NAME.svg"
say "icon: $ICON_DIR/$ICON_NAME.svg"

# --------------------------------------------------------------- 3. .desktop
mkdir -p "$APPS_DIR"
cat >"$APPS_DIR/$DESKTOP_NAME" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=Unofficial Wispr Flow
GenericName=Voice Dictation
Comment=Voice dictation (unofficial Wispr Flow client)
Icon=$ICON_NAME
Exec="$REPO"/scripts/wispr-app.sh
Terminal=false
Categories=Utility;Accessibility;
Keywords=wisprflow;wispr;dictation;voice;speech;text;
StartupNotify=false
# The daemon owns no toplevel window (the X11 grab lives on the root window in
# src/x11helper.js), so nothing can be group-matched; pinning StartupWMClass to
# the grab-owning process name keeps GNOME from ever grouping an unrelated
# window under this launcher, and StartupNotify=false stops the spinner
# immediately since the launcher exits after starting the daemon.
StartupWMClass=x11helper
EOF
say "launcher: $APPS_DIR/$DESKTOP_NAME"

# ------------------------------------------------------------------ 4. mime
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPS_DIR" || true
else
  say "update-desktop-database not found — skipping (GNOME reads the file directly)"
fi

cat <<EOF

Done. Re-run this script any time; it is idempotent.
  Super key → type "wisprflow" → Wispr Flow
  autostart: systemctl --user enable wispr-cleanroom (already done)
       stop: systemctl --user disable wispr-cleanroom
       logs: journalctl --user -u wispr-cleanroom -f
  Wayland: also enable the GNOME extension — gnome-extensions enable wispr-cleanroom@bravix
EOF
