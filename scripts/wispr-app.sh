#!/usr/bin/env bash
# wispr-app.sh — app-like launcher for the Wispr Flow cleanroom daemon.
#
# Installed as the Exec= target of wispr-cleanroom.desktop (Super → "wisprflow").
# Behavior:
#   - daemon already running (systemd --user)  → notify "already running", exit 0
#   - systemd present, daemon idle             → systemctl --user start + notify
#   - systemctl missing or the start fails     → nohup fallback:
#       node src/cli.js daemon >> ~/.cache/wispr-cleanroom/daemon.log 2>&1 &
#   - Wayland session                          → check the GNOME Shell extension
#     (wispr-cleanroom@bravix) and print/notify a hint when it is not enabled.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT="wispr-cleanroom"
EXT_UUID="wispr-cleanroom@bravix"
LOG_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/wispr-cleanroom"
LOG_FILE="$LOG_DIR/daemon.log"

# note MSG — notify-send when available, always echoed.
note() {
  local msg="$1"
  if command -v notify-send >/dev/null 2>&1; then
    notify-send -a "Wispr Flow" "$msg" || true
  fi
  echo "[wispr-flow] $msg"
}

have_systemctl() { command -v systemctl >/dev/null 2>&1; }
unit_active()    { systemctl --user is-active --quiet "$UNIT"; }

# 1. already running?
if have_systemctl && unit_active; then
  note "Wispr Flow already running"
  exit 0
fi

# 2. start via systemd --user (start blocks until the unit has exec'd, so an
#    immediate is-active check is meaningful).
started=0
if have_systemctl; then
  if systemctl --user start "$UNIT" 2>/dev/null && unit_active; then
    note "Wispr Flow started — press the hotkey to dictate"
    started=1
  fi
fi

# 3. fallback: no systemd user session (or the unit failed to stay up) —
#    run the daemon in the background; this process inherits the graphical
#    session env from the .desktop launch, which is exactly what it needs.
if [[ "$started" -eq 0 ]]; then
  mkdir -p "$LOG_DIR"
  echo "--- $(date -Iseconds) launched by ${0##*/} (nohup fallback) ---" >>"$LOG_FILE"
  nohup "${NODE_BIN:-$(command -v node || echo /usr/bin/node)}" "$REPO_DIR/src/cli.js" \
    daemon >>"$LOG_FILE" 2>&1 &
  local_pid=$!
  sleep 1
  if kill -0 "$local_pid" 2>/dev/null; then
    note "Wispr Flow started — press the hotkey to dictate"
    echo "[wispr-flow] (nohup fallback — log: $LOG_FILE)"
  else
    note "Wispr Flow failed to start — see $LOG_FILE"
    exit 1
  fi
fi

# 4. Wayland: the hotkey + injection live in the GNOME Shell extension.
#    Hint when it is missing or disabled (note: "DISABLED" contains the
#    substring "ENABLED", so match the State: line precisely).
if [[ "${XDG_SESSION_TYPE:-}" == "wayland" || -n "${WAYLAND_DISPLAY:-}" ]]; then
  if command -v gnome-extensions >/dev/null 2>&1; then
    ext_state="$(gnome-extensions show "$EXT_UUID" 2>/dev/null || true)"
    if ! grep -Eq 'State:[[:space:]]+ENABLED' <<<"$ext_state"; then
      note "Wispr Flow needs the GNOME extension on Wayland — run: gnome-extensions enable $EXT_UUID"
    fi
  else
    note "Wayland detected but gnome-extensions not found — install the extension (cd extension && ./install.sh) for the hotkey"
  fi
fi
