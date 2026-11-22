// wispr-cleanroom GNOME Shell extension (GNOME 45+, ESM).
//
// Owns the global hotkey on Wayland (Main.wm.addKeybinding with the
// extension's own gschema) and the text injection (St.Clipboard + synthetic
// Ctrl+V — the clipboard-indicator pattern). The audio/cloud pipeline lives
// in the Node daemon, reached over session D-Bus:
//   name dev.bravix.WisprCleanroom, path /dev/bravix/WisprCleanroom
//   ToggleDictation() -> ('recording','') or ('done','<transcript>')
//
// Build-server note: there is no GNOME Shell here, so the exact Clutter
// key-event synthesis sequence is implemented in defensive tiers
// (struct-field write -> setters -> ydotool -> clipboard-only) and is the
// main 'verify-on-box' item.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const BUS_NAME = 'dev.bravix.WisprCleanroom';
const OBJECT_PATH = '/dev/bravix/WisprCleanroom';
const CLIPBOARD_RESTORE_MS = 150;

const IFACE_XML = `
<node>
  <interface name="dev.bravix.WisprCleanroom">
    <method name="ToggleDictation">
      <arg type="s" direction="out" name="status"/>
      <arg type="s" direction="out" name="text"/>
    </method>
    <property type="s" name="Status" access="read"/>
    <signal name="Fail">
      <arg type="s" name="error"/>
    </signal>
  </interface>
</node>`;

const ProxyWrapper = Gio.DBusProxy.makeProxyWrapper(IFACE_XML);

export default class WisprCleanroomExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._busy = false;   // a toggle call is in flight
        this._proxy = null;
        this._proxyReady = false;

        this._watchId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            BUS_NAME,
            Gio.BusNameWatcherFlags.NONE,
            this._onNameAppeared.bind(this),
            this._onNameVanished.bind(this));

        Main.wm.addKeybinding(
            'toggle-dictation',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.ALL,
            this._onHotkey.bind(this));

        this._log('enabled');
    }

    disable() {
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = null;
        }
        Main.wm.removeKeybinding('toggle-dictation');
        if (this._proxy) {
            try { this._proxy.disconnectSignal(this._failSignalId); } catch (e) {}
            this._proxy = null;
        }
        this._proxyReady = false;
        this._busy = false;
        this._settings = null;
        this._log('disabled');
    }

    _log(msg) {
        console.log(`[wispr-cleanroom] ${msg}`);
    }

    _onNameAppeared(conn, name, owner) {
        try {
            this._proxy = new ProxyWrapper(Gio.BusType.SESSION, BUS_NAME, OBJECT_PATH,
                (proxy, err) => {
                    if (err) {
                        this._log(`proxy error: ${err.message}`);
                        return;
                    }
                    this._proxyReady = true;
                    this._failSignalId = proxy.connectSignal('Fail', (p, sName, args) => {
                        this._notify('Wispr dictation error', String(args[0]));
                    });
                });
        } catch (e) {
            this._log(`proxy construction failed: ${e.message}`);
            return;
        }
        this._log(`daemon appeared on the bus (owner ${owner})`);
    }

    _onNameVanished() {
        this._proxyReady = false;
        if (this._proxy) {
            try { this._proxy.disconnectSignal(this._failSignalId); } catch (e) {}
            this._proxy = null;
        }
        this._log('daemon left the bus');
    }

    async _onHotkey() {
        if (this._busy) {
            this._log('toggle already in flight — ignoring');
            return;
        }
        if (!this._proxyReady || !this._proxy) {
            this._notify('Wispr dictation', 'daemon not running — start it with `node src/cli.js daemon`');
            return;
        }
        this._busy = true;
        let status = null, text = null;
        try {
            const res = await this._proxy.ToggleDictationRemote();
            [status, text] = [String(res?.[0]), String(res?.[1] ?? '')];
        } catch (err) {
            this._busy = false;
            const msg = String(err?.message || err);
            if (/Relogin|re-?login|unauthenticated/i.test(msg))
                this._notify('Wispr dictation', 're-login required — run `node src/cli.js login`, then restart the daemon');
            else
                this._notify('Wispr dictation', msg);
            return;
        }
        this._busy = false;

        if (status === 'recording')
            return; // recording; next press stops + transcribes
        if (status === 'done') {
            if (text)
                this._paste(text);
            else
                this._notify('Wispr dictation', 'no transcript returned');
            return;
        }
        if (status === 'transcribing')
            this._log('daemon still transcribing — press ignored');
    }

    /**
     * Paste at cursor (clipboard-indicator pattern):
     *   1. stash current clipboard text
     *   2. put the transcript on the clipboard
     *   3. synthesize Ctrl+V on the stage
     *   4. ~150 ms later restore the stashed clipboard text
     */
    _paste(text) {
        try {
            const clipboard = St.Clipboard.get_default();
            clipboard.get_text(St.ClipboardType.CLIPBOARD, (cb, saved) => {
                this._savedClip = saved ?? '';
                clipboard.set_text(St.ClipboardType.CLIPBOARD, text);
                this._synthesizeCtrlV();
                // restore AFTER the paste event has been delivered
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLIPBOARD_RESTORE_MS, () => {
                    clipboard.set_text(St.ClipboardType.CLIPBOARD, this._savedClip ?? '');
                    return GLib.SOURCE_REMOVE;
                });
            });
            this._log(`pasting ${text.length} chars`);
        } catch (err) {
            this._log(`paste failed: ${err}`);
            this._notify('Wispr dictation', `paste failed: ${err}`);
        }
    }

    /** Synthesize Ctrl+V. Tiered, each in try/catch (verify-on-box). */
    _synthesizeCtrlV() {
        // Tier 1: direct struct-field writes on Clutter.Event (union member
        // `key` is ClutterKeyEvent with public keyval/modifier_state fields).
        try {
            for (const press of [true, false]) {
                const ev = Clutter.Event.new(press ? Clutter.EventType.KEY_PRESS : Clutter.EventType.KEY_RELEASE);
                ev.key.keyval = Clutter.KEY_v;
                ev.key.modifier_state = Clutter.ModifierType.CONTROL_MASK;
                ev.key.hardware_keycode = 0;
                try { ev.key.time = Clutter.CURRENT_TIME; } catch (e) {}
                global.stage.event(ev, false);
            }
            this._log('Ctrl+V synthesized (struct-field path)');
            return;
        } catch (err) {
            this._log(`Ctrl+V tier1 failed: ${err.message || err}`);
        }
        // Tier 2: setter-style API (present on some builds)
        try {
            for (const press of [true, false]) {
                const ev = Clutter.Event.new(press ? Clutter.EventType.KEY_PRESS : Clutter.EventType.KEY_RELEASE);
                if (typeof ev.set_keyval !== 'function') throw new Error('set_keyval unavailable');
                ev.set_keyval(Clutter.KEY_v);
                if (typeof ev.set_state === 'function') ev.set_state(Clutter.ModifierType.CONTROL_MASK);
                global.stage.event(ev, false);
            }
            this._log('Ctrl+V synthesized (setter path)');
            return;
        } catch (err) {
            this._log(`Ctrl+V tier2 failed: ${err.message || err}`);
        }
        // Tier 3: ydotool subprocess (works if ydotoold is running)
        try {
            const sub = Gio.Subprocess.new(
                ['ydotool', 'key', '29:1', '47:1', '47:0', '29:0'],
                Gio.SubprocessFlags.NONE);
            this._log(`Ctrl+V via ydotool (pid ${sub.get_identifier()})`);
            return;
        } catch (err) {
            this._log(`ydotool fallback unavailable: ${err.message || err}`);
        }
        // Tier 4: transcript stays on the clipboard; user pastes manually
        this._notify('Wispr dictation',
            'could not auto-paste — the transcript is on your clipboard (Ctrl+V)');
    }

    _notify(title, body) {
        try {
            const source = new MessageTray.Source('wispr-cleanroom', 'audio-input-microphone');
            Main.messageTray.add(source);
            const n = new MessageTray.Notification(source, title, body);
            n.setTransient(true);
            source.showNotification(n);
        } catch (err) {
            this._log(`notification failed: ${err}`);
        }
    }
}
