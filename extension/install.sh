#!/usr/bin/env bash
# Install the wispr-cleanroom GNOME Shell extension (user-level, no root).
#
#   ./install.sh          install (or update) the extension
#   ./install.sh -u       uninstall
#
# What it does:
#   1. copies extension files to ~/.local/share/gnome-shell/extensions/wispr-cleanroom@bravix/
#   2. compiles the settings schema in place (glib-compile-schemas)
#   3. prints how to enable it (Extensions app / gnome-extensions-cli) and
#      reminds about relogin (Wayland cannot hot-reload the shell).
set -euo pipefail

UUID="wispr-cleanroom@bravix"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

if [[ "${1:-}" == "-u" || "${1:-}" == "--uninstall" ]]; then
  rm -rf "$DEST_DIR"
  echo "removed $DEST_DIR"
  exit 0
fi

if ! command -v glib-compile-schemas >/dev/null 2>&1; then
  echo "error: glib-compile-schemas not found — install it first:" >&2
  echo "  sudo apt install -y libglib2.0-bin" >&2
  exit 1
fi

for f in metadata.json extension.js prefs.js schemas/org.gnome.shell.extensions.wisprcleanroom.gschema.xml; do
  if [[ ! -f "$SRC_DIR/$f" ]]; then
    echo "error: $SRC_DIR/$f missing — run this script from the repo's extension/ dir" >&2
    exit 1
  fi
done

# sanity: uuid in metadata.json must match the directory name
node -e '
const m = require(process.argv[1]);
if (m.uuid !== process.argv[2]) { console.error("uuid mismatch: " + m.uuid); process.exit(1); }
if (!m["settings-schema"]) { console.error("metadata.json missing settings-schema"); process.exit(1); }
if (!Array.isArray(m["shell-version"]) || !m["shell-version"].length) { console.error("bad shell-version"); process.exit(1); }
console.log("metadata ok: " + m.uuid + " (GNOME " + m["shell-version"].join(", ") + ")");
' "$SRC_DIR/metadata.json" "$UUID"

mkdir -p "$DEST_DIR/schemas"
cp "$SRC_DIR/metadata.json" "$SRC_DIR/extension.js" "$SRC_DIR/prefs.js" "$DEST_DIR/"
cp "$SRC_DIR/schemas/org.gnome.shell.extensions.wisprcleanroom.gschema.xml" "$DEST_DIR/schemas/"
rm -f "$DEST_DIR/schemas/gschemas.compiled"
glib-compile-schemas "$DEST_DIR/schemas/"

echo ""
echo "installed: $DEST_DIR"
echo "schema compiled: $(ls "$DEST_DIR/schemas/gschemas.compiled")"
echo ""
echo "next steps:"
echo "  1. log out and back in (Wayland cannot reload the shell with Alt-F2 r)"
echo "  2. enable the extension:"
echo "       gnome-extensions enable wispr-cleanroom@bravix"
echo "     (or open the Extensions app and toggle it on; install with"
echo "      sudo apt install gnome-shell-extension-manager if missing)"
echo "  3. make sure the daemon is running (it owns the D-Bus name):"
echo "       node src/cli.js daemon    # or systemctl --user start wispr-cleanroom"
echo "  4. verify the D-Bus surface:"
echo "       gdbus introspect --session --dest dev.bravix.WisprCleanroom --object-path /dev/bravix/WisprCleanroom"
echo "  5. test the shortcut (default Ctrl+Alt+Space) in any text field"
