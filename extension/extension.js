// wispr-cleanroom GNOME Shell extension (GNOME 45+, ESM).
//
// Owns the global hotkey on Wayland (Main.wm.addKeybinding with the
// extension's own gschema) and the text injection (St.Clipboard + synthetic
// Ctrl+V — the clipboard-indicator pattern). The audio/cloud pipeline lives
// in the Node daemon, reached over session D-Bus:
//   name dev.bravix.WisprCleanroom, path /dev/bravix/WisprCleanroom
//   ToggleDictation() -> ('recording','') or ('done','<transcript>')
//   StateChanged(s)   -> 'recording' | 'transcribing' | 'idle'
//   Level(d)          -> peak audio level 0..1 at ~20 Hz while recording
//
// Recording pill (M5): while recording, a small always-on-top pill with a
// live waveform (St.DrawingArea, 24 bars from the rolling Level history)
// floats at the bottom-center of the primary monitor — red pulsing dot while
// recording, amber while transcribing, fade-out on idle. The pill is added
// via Main.layoutManager.addChrome with affectsInputRegion:false and
// reactive:false, so pointer events pass through it (never steals focus).
// Escape hatches: gschema keys 'show-pill' (b) and 'pill-position' (enum).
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

// recording pill geometry
const PILL_W = 180;
const PILL_H = 44;
const PILL_MARGIN = 48;
const WAVE_W = 120;
const WAVE_H = 28;
const WAVE_BARS = 24;
const REPAINT_MIN_MS = 33; // ~30 fps repaint cap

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
    <signal name="StateChanged">
      <arg type="s" name="state"/>
    </signal>
    <signal name="Level">
      <arg type="d" name="level"/>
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

        this._initPill();

        this._log('enabled');
    }

    disable() {
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = null;
        }
        Main.wm.removeKeybinding('toggle-dictation');
        if (this._proxy) {
            for (const id of this._signalIds ?? [])
                try { this._proxy.disconnectSignal(id); } catch (e) {}
            this._signalIds = [];
            this._proxy = null;
        }
        this._proxyReady = false;
        this._busy = false;
        this._destroyPill();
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
                    this._signalIds = [];
                    this._signalIds.push(proxy.connectSignal('Fail', (p, sName, args) => {
                        this._notify('Wispr dictation error', String(args[0]));
                    }));
                    this._signalIds.push(proxy.connectSignal('StateChanged', (p, sName, args) => {
                        this._onStateChanged(String(args[0]));
                    }));
                    this._signalIds.push(proxy.connectSignal('Level', (p, sName, args) => {
                        this._onLevel(Number(args[0]));
                    }));
                    // if the daemon is already mid-recording when we (re)connect
                    // (extension reload, daemon restart), sync the pill from Status
                    try {
                        this._proxy.GetRemote('Status').then(res => {
                            const mode = String(res?.[0]?.unpack?.() ?? res?.[0] ?? 'idle');
                            if (mode === 'recording' || mode === 'transcribing')
                                this._onStateChanged(mode);
                        }).catch(e => this._log(`Status sync failed: ${e.message || e}`));
                    } catch (e) { this._log(`Status sync unavailable: ${e.message || e}`); }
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
            for (const id of this._signalIds ?? [])
                try { this._proxy.disconnectSignal(id); } catch (e) {}
            this._signalIds = [];
            this._proxy = null;
        }
        // daemon gone: make sure a stale pill doesn't linger on screen
        this._pillSetState('idle');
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

    // ------------------------------------------------------------------
    // Recording pill (M5)
    // ------------------------------------------------------------------

    /** Pill lifecycle: create lazily, reuse across utterances. */
    _initPill() {
        this._pill = null;
        this._pillDot = null;
        this._pillWave = null;
        this._pillState = 'idle';
        this._levels = [];
        this._lastPaint = 0;
        this._paintPending = false;
        this._settingsHandlers = [];
    }

    _destroyPill() {
        this._pillSetState('idle');
        if (this._settings) {
            for (const id of this._settingsHandlers)
                try { this._settings.disconnect(id); } catch (e) {}
        }
        this._settingsHandlers = [];
        this._pill = null;
    }

    _pillShowEnabled() {
        try { return this._settings?.get_boolean('show-pill') ?? false; } catch (e) { return false; }
    }

    /** Build (once) and return the pill actor; null when disabled. */
    _ensurePill() {
        if (this._pill) return this._pill;
        if (!this._pillShowEnabled()) return null;

        const dot = new St.Bin({
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            width: 10,
            height: 10,
            style: 'background-color: #e5484d; border-radius: 5px;',
        });

        const wave = new St.DrawingArea({ width: WAVE_W, height: WAVE_H });
        wave.connect('repaint', this._onWaveRepaint.bind(this));

        const box = new St.BoxLayout({ style: 'spacing: 10px;' });
        // left padding via the container's padding; dot then waveform
        box.add_child(dot);
        box.add_child(wave);

        const pill = new St.Bin({
            width: PILL_W,
            height: PILL_H,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            reactive: false,          // pointer passes through — never steals focus
            opacity: 0,               // animated in
        });
        pill.set_child(box);
        pill.set_style(
            `background-color: rgba(20, 22, 30, 0.85);` +
            `border-radius: 22px;` +
            `padding: 8px 14px;`);

        Main.layoutManager.addChrome(pill, { affectsInputRegion: false, trackFullscreen: true });

        this._pill = pill;
        this._pillDot = dot;
        this._pillWave = wave;

        // reposition live if the user flips the position key
        this._settingsHandlers.push(this._settings.connect('changed::pill-position', () => {
            this._positionPill();
        }));
        this._settingsHandlers.push(this._settings.connect('changed::show-pill', () => {
            if (!this._pillShowEnabled()) {
                this._removePillFromUi();
            } else if (this._pillState !== 'idle') {
                this._pillSetState(this._pillState); // rebuild in the new mode
            }
        }));
        this._positionPill();
        return pill;
    }

    _positionPill() {
        if (!this._pill) return;
        let pos = 'bottom-center';
        try { pos = this._settings?.get_string('pill-position') ?? 'bottom-center'; } catch (e) {}
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor) return;
        const x = monitor.x + Math.max(0, Math.floor((monitor.width - PILL_W) / 2));
        const y = pos === 'top-center'
            ? monitor.y + PILL_MARGIN
            : monitor.y + monitor.height - PILL_H - PILL_MARGIN;
        this._pill.set_position(x, y);
    }

    /** state: 'recording' | 'transcribing' | 'idle' */
    _pillSetState(state) {
        const prev = this._pillState;
        this._pillState = state;

        if (state === 'idle') {
            this._stopPulse();
            if (this._pill) {
                this._pill.ease({
                    opacity: 0,
                    duration: 250,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => { if (this._pillState === 'idle') this._removePillFromUi(); },
                });
            }
            return;
        }

        // recording / transcribing
        if (!this._ensurePill()) return; // show-pill disabled
        if (prev === 'idle') {
            // animate in: slide up 12px + fade
            this._pill.set_opacity(0);
            this._pill.set_translation(0, 12, 0);
            this._pill.ease({
                opacity: 255,
                translation_y: 0,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        if (state === 'recording') {
            this._stopPulse();
            this._pillDot.set_style('background-color: #e5484d; border-radius: 5px;');
            this._startPulse();
        } else { // transcribing
            this._stopPulse();
            this._pillDot.set_style('background-color: #f5a524; border-radius: 5px;');
            // gentle amber pulse while waiting for the transcript
            this._startPulse(1600, 0.35, 0.85);
            this._requestRepaint(); // freeze bars as-is
        }
    }

    /** Red-dot pulse: opacity ~1.0 -> ~0.35 loop via Clutter repeat animations. */
    _startPulse(periodMs = 1200, minAlpha = 0.35, maxAlpha = 1.0) {
        this._stopPulse();
        const dot = this._pillDot;
        if (!dot) return;
        const dur = Math.max(80, Math.floor(periodMs / 2));
        const easeOnce = (from, to, onComplete) => {
            dot.set_opacity(Math.round(from * 255));
            dot.ease({
                opacity: Math.round(to * 255),
                duration: dur,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                onComplete,
            });
        };
        const loop = () => {
            if (this._pillState !== 'recording' && this._pillState !== 'transcribing') return;
            easeOnce(maxAlpha, minAlpha, () => easeOnce(minAlpha, maxAlpha, loop));
        };
        loop();
    }

    _stopPulse() {
        const dot = this._pillDot;
        if (dot) {
            dot.remove_all_transitions();
            dot.set_opacity(255);
        }
    }

    _removePillFromUi() {
        if (!this._pill) return;
        this._stopPulse();
        this._pill.remove_all_transitions();
        this._pill.set_opacity(0);
        try { Main.layoutManager.removeChrome(this._pill); } catch (e) {}
        this._pill = null;
        this._pillDot = null;
        this._pillWave = null;
        this._levels = [];
    }

    _onStateChanged(state) {
        this._pillSetState(state);
    }

    _onLevel(level) {
        if (this._pillState !== 'recording') return;
        this._levels.push(Math.min(1, Math.max(0, level)));
        if (this._levels.length > WAVE_BARS)
            this._levels.splice(0, this._levels.length - WAVE_BARS);
        this._requestRepaint();
    }

    /** Repaint at most ~30 fps regardless of the ~20 Hz signal cadence. */
    _requestRepaint() {
        const wave = this._pillWave;
        if (!wave) return;
        if (this._paintPending) return;
        const since = Date.now() - this._lastPaint;
        if (since >= REPAINT_MIN_MS) {
            this._lastPaint = Date.now();
            wave.queue_repaint();
            return;
        }
        this._paintPending = true;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, REPAINT_MIN_MS - since, () => {
            this._paintPending = false;
            this._lastPaint = Date.now();
            if (this._pillWave) this._pillWave.queue_repaint();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Waveform painter: 24 vertical bars from the rolling level history,
     * soft blue->violet gradient by height (Wispr-ish). Transcribing freezes
     * the bars (no new Level signals arrive) — the amber dot carries the
     * "working" cue.
     */
    _onWaveRepaint(area) {
        const [w, h] = area.get_surface_size();
        const cr = area.get_context();
        try {
            // clear the surface (Cairo.Operator.CLEAR = 0, OVER = 2 — numeric
            // forms are stable across GJS 45..49)
            cr.setOperator(0);
            cr.setSourceRGBA(1, 1, 1, 0);
            cr.rectangle(0, 0, w, h);
            cr.fill();
            cr.setOperator(2);
            const n = this._levels.length;
            if (n === 0) return;
            const slot = w / WAVE_BARS;
            const barW = Math.max(2, Math.floor(slot * 0.6));
            const levels = this._levels.slice();
            for (let i = 0; i < n; i++) {
                const v = levels[i];
                const barH = Math.max(3, Math.round(v * (h - 2)));
                const x = Math.floor(i * slot + (slot - barW) / 2);
                const y = Math.floor((h - barH) / 2);
                // gradient by height: low = soft blue, tall = violet
                const t = Math.min(1, v);
                const r = 0.35 + 0.45 * t;
                const g = 0.55 - 0.25 * t;
                const b = 0.95;
                cr.setSourceRGBA(r, g, b, 0.9);
                // rounded bar via four arcs (falls back to a plain rectangle)
                const rad = Math.min(barW / 2, barH / 2, 2.5);
                cr.newSubPath();
                if (typeof cr.arc === 'function') {
                    cr.arc(x + rad, y + rad, rad, Math.PI, 1.5 * Math.PI);
                    cr.arc(x + barW - rad, y + rad, rad, -0.5 * Math.PI, 0);
                    cr.arc(x + barW - rad, y + barH - rad, rad, 0, 0.5 * Math.PI);
                    cr.arc(x + rad, y + barH - rad, rad, 0.5 * Math.PI, Math.PI);
                    cr.closePath();
                } else {
                    cr.rectangle(x, y, barW, barH);
                }
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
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
