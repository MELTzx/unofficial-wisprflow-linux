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
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const BUS_NAME = 'dev.bravix.WisprCleanroom';
const OBJECT_PATH = '/dev/bravix/WisprCleanroom';
const CLIPBOARD_RESTORE_MS = 400;
const PASTE_DELAY_MS = 120; // let set_text land before Ctrl+V

/**
 * Audit B1/C14: strip control characters and bidi/zero-width overrides from
 * anything heading for uinput keystrokes or the clipboard. Cloud-controlled
 * transcripts must never synthesize Return/Tab/Escape or reorder visible
 * text (Trojan-Source). Printable text passes through unchanged.
 */
function sanitizeForTyping(text) {
    return String(text)
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')   // C0, DEL, C1
        .replace(/[\u2028\u2029]/g, ' ')                    // line/para separators
        .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
        .trim();
}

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
    <method name="RenewToken">
      <arg type="s" direction="out" name="result"/>
    </method>
    <method name="TokenInfo">
      <arg type="s" direction="out" name="info"/>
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

/**
 * Panel indicator (M7): mic icon + status dot in the top bar, dropdown with
 * dictation state, toggle, prefs, daemon restart, log viewer, and token
 * renew. Status reflects the D-Bus name presence + last StateChanged mode.
 */
class WisprIndicator extends PanelMenu.Button {
    static {
        GObject.registerClass(this);
    }

    constructor(ext) {
        super(0.0, 'Wispr Cleanroom', false);
        this._ext = ext;

        const box = new St.BoxLayout({ style: 'spacing: 6px;' });
        this._icon = new St.Icon({
            icon_name: 'audio-input-microphone-symbolic',
            style_class: 'system-status-icon',
        });
        this._dot = new St.Bin({
            width: 8, height: 8,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'background-color: #666666; border-radius: 4px;',
        });
        box.add_child(this._icon);
        box.add_child(this._dot);
        this.add_child(box);

        this._stateItem = new PopupMenu.PopupMenuItem('Daemon: not running', { reactive: false });
        this._tokenItem = new PopupMenu.PopupMenuItem('Token: —', { reactive: false });
        this.menu.addMenuItem(this._stateItem);
        this.menu.addMenuItem(this._tokenItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._toggleItem = new PopupMenu.PopupMenuItem('Toggle dictation');
        this._toggleItem.connect('activate', () => { this._ext.runToggle(); });
        this.menu.addMenuItem(this._toggleItem);

        const renewItem = new PopupMenu.PopupMenuItem('Renew login token');
        renewItem.connect('activate', () => { this._ext.runRenew(); });
        this.menu.addMenuItem(renewItem);

        const prefsItem = new PopupMenu.PopupMenuItem('Preferences…');
        prefsItem.connect('activate', () => { this._ext.openPrefs(); });
        this.menu.addMenuItem(prefsItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const restartItem = new PopupMenu.PopupMenuItem('Restart daemon');
        restartItem.connect('activate', () => { this._ext.restartDaemon(); });
        this.menu.addMenuItem(restartItem);
        const logsItem = new PopupMenu.PopupMenuItem('View logs');
        logsItem.connect('activate', () => { this._ext.viewLogs(); });
        this.menu.addMenuItem(logsItem);

        // refresh the token line each time the menu opens
        this.menuOpenId = this.menu.connect('open-state-changed', (_menu, open) => {
            if (open) this.refreshTokenLine();
        });
    }

    /** daemonUp: bool, mode: 'idle' | 'recording' | 'transcribing' */
    sync(daemonUp, mode) {
        const colors = { idle: '#3584e4', recording: '#e5484d', transcribing: '#f5a524' };
        const dotColor = daemonUp ? (colors[mode] ?? colors.idle) : '#666666';
        this._dot.set_style(`background-color: ${dotColor}; border-radius: 4px;`);
        const modeLabel = { idle: 'idle', recording: 'recording', transcribing: 'transcribing' }[mode] ?? mode;
        this._stateItem.label.text = daemonUp
            ? `Daemon: running (${modeLabel})`
            : 'Daemon: not running';
        this._icon.opacity = daemonUp ? 255 : 130;
    }

    refreshTokenLine() {
        const proxy = this._ext._proxy;
        if (!this._ext._proxyReady || !proxy) {
            this._tokenItem.label.text = 'Token: (daemon not running)';
            return;
        }
        new Promise((resolve, reject) => {
            proxy.TokenInfoRemote((outArgs, err) => {
                if (err) reject(err);
                else resolve(outArgs);
            });
        }).then((res) => {
            // GJS may deliver the 's' out-arg as a plain string or wrapped
            // GLib.Variant — normalize before parsing
            const raw = res?.[0];
            const info = typeof raw === 'string' ? raw
                : typeof raw?.unpack === 'function' ? String(raw.unpack())
                : typeof raw?.deepUnpack === 'function' ? String(raw.deepUnpack())
                : String(raw ?? 'none');
            if (info === 'none') { this._tokenItem.label.text = 'Token: none — run login'; return; }
            const [state, expiry, email = ''] = info.split(' ');
            const when = Number.isFinite(Date.parse(expiry))
                ? new Date(expiry).toLocaleString()
                : 'unknown expiry';
            this._tokenItem.label.text = `Token: ${state}, expires ${when}${email ? ` (${email})` : ''}`;
        }).catch((e) => {
            this._tokenItem.label.text = `Token: unavailable (${e.message ?? e})`;
        });
    }

    destroy() {
        if (this.menuOpenId) { try { this.menu.disconnect(this.menuOpenId); } catch (e) {} }
        this.menuOpenId = null;
        super.destroy();
    }
}

export default class WisprCleanroomExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._busy = false;   // a toggle call is in flight
        this._proxy = null;
        this._proxyReady = false;
        this._mode = 'idle';      // last known daemon mode (for the indicator)
        this._daemonUp = false;   // name watched on the bus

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
        this._initIndicator();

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
        this._destroyIndicator();
        this._settings = null;
        this._log('disabled');
    }

    _log(msg) {
        console.log(`[wispr-cleanroom] ${msg}`);
    }

    _onNameAppeared(conn, name, owner) {
        this._daemonUp = true;
        this._refreshIndicator();
        // the name-watcher hands us the session GDBusConnection as the first
        // callback argument — pass it straight to the proxy builder. (Round 3
        // called Gio.DBus.get(), which does not exist in GJS — g_bus_get is
        // Gio.bus_get with a (source, res)/get_finish callback shape — so the
        // proxy was never built and every hotkey press said 'daemon not
        // running' even with the daemon healthy on the bus.)
        try {
            this._makeProxy(conn);
        } catch (e) {
            this._log(`proxy construction failed: ${e.message} — retrying with bus-type overload`);
            try { this._makeProxy(Gio.BusType.SESSION); } catch (e2) {
                this._log(`proxy retry failed: ${e2.message}`);
            }
        }
        this._log(`daemon appeared on the bus (owner ${owner})`);
    }

    _makeProxy(conn) {
        try {
            this._proxy = new ProxyWrapper(conn, BUS_NAME, OBJECT_PATH, (proxy, err) => {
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
                        this._proxy.Get('org.freedesktop.DBus.Properties', 'Status')
                            .then(res => {
                                const mode = String(res?.deepUnpack?.() ?? res?.unpack?.() ?? res ?? 'idle');
                                if (mode === 'recording' || mode === 'transcribing')
                                    this._onStateChanged(mode);
                            }).catch(e => this._log(`Status sync failed: ${e.message || e}`));
                    } catch (e) { this._log(`Status sync unavailable: ${e.message || e}`); }
                });
        } catch (e) {
            this._log(`proxy construction failed: ${e.message}`);
        }
    }

    _onNameVanished() {
        this._proxyReady = false;
        this._daemonUp = false;
        if (this._proxy) {
            for (const id of this._signalIds ?? [])
                try { this._proxy.disconnectSignal(id); } catch (e) {}
            this._signalIds = [];
            this._proxy = null;
        }
        // daemon gone: make sure a stale pill doesn't linger on screen
        this._pillSetState('idle');
        this._mode = 'idle';
        this._refreshIndicator();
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
            // GJS proxy API truth: <Method>Remote(args..., CALLBACK) is the
            // callback form; <Method>Async(args...) returns a Promise. The
            // callback receives (outArgsArray, err) — outArgs for a (ss)
            // method is a 2-string array. (We previously awaited *Remote,
            // which resolves undefined — the empty-reply bug.)
            const res = await new Promise((resolve, reject) => {
                this._proxy.ToggleDictationRemote((outArgs, err) => {
                    if (err) reject(err);
                    else resolve(outArgs);
                });
            });
            // GJS proxies return an array of out-args; members may arrive as
            // plain strings or wrapped GLib.Variants depending on the GJS
            // version — normalize both shapes.
            const unpack = (v) => {
                if (v === null || v === undefined) return '';
                if (typeof v === 'string') return v;
                if (typeof v?.deepUnpack === 'function') { const u = v.deepUnpack(); return Array.isArray(u) ? String(u[0] ?? '') : String(u); }
                if (typeof v?.unpack === 'function') return String(v.unpack());
                return String(v);
            };
            // GJS reply shapes seen in the wild: plain array of out-args,
            // a wrapped GLib.Variant tuple (res[0] undefined on Variants —
            // the exact 'empty reply' Melvin hit), or spread single-arg.
            // Normalize the CONTAINER first, then the members.
            const deref = (r) => {
                if (r === null || r === undefined) return r;
                if (Array.isArray(r)) return r;
                if (typeof r?.deepUnpack === 'function') { const u = r.deepUnpack(); return Array.isArray(u) ? u : [u]; }
                if (typeof r?.unpack === 'function') { const u = r.unpack(); return Array.isArray(u) ? u : [u]; }
                return [r];
            };
            try {
                // audit D-1: shape only — never log the reply body (full
                // transcript would land in the gnome-shell journal)
                this._log(`toggle reply shape: ${typeof res} len ${res?.length ?? 'n/a'}`);
            } catch (e) {}
            const tuple = deref(res);
            let a0 = tuple?.[0], a1 = tuple?.[1];
            if (Array.isArray(tuple) && tuple.length === 1 && Array.isArray(tuple[0])) { [a0, a1] = tuple[0]; }
            [status, text] = [unpack(a0), unpack(a1)];
            this._log(`toggle reply: status=${JSON.stringify(status)} text=${JSON.stringify(text.slice(0, 40))}${text.length > 40 ? '…' : ''}`);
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
            if (text) {
                this._log('pasting transcript now');
                this._paste(text);
            } else {
                this._log('done with empty text');
                this._notify('Wispr dictation', 'no transcript returned');
            }
            return;
        }
        if (status === 'transcribing')
            this._log('daemon still transcribing — press ignored');
    }

    // ------------------------------------------------------------------
    // Panel indicator + menu (M7 GUI surface)
    // ------------------------------------------------------------------

    _initIndicator() {
        this._indicator = new WisprIndicator(this);
        Main.panel.addToStatusArea('wispr-cleanroom', this._indicator, 0, 'right');
        this._refreshIndicator();
    }

    _destroyIndicator() {
        if (this._indicator) {
            try { this._indicator.destroy(); } catch (e) {}
            this._indicator = null;
        }
    }

    /** Push current daemon/mode state into the indicator. */
    _refreshIndicator() {
        try { this._indicator?.sync(this._daemonUp, this._mode); } catch (e) {}
    }

    // ------------------------------------------------------------------
    // Indicator actions (M7) — thin wrappers usable from the menu
    // ------------------------------------------------------------------

    runToggle() {
        this._onHotkey().catch((e) => this._log(`toggle failed: ${e.message ?? e}`));
    }

    runRenew() {
        if (!this._proxyReady || !this._proxy) {
            this._notify('Wispr dictation', 'daemon not running — cannot renew token');
            return;
        }
        new Promise((resolve, reject) => {
            this._proxy.RenewTokenRemote((outArgs, err) => {
                if (err) reject(err);
                else resolve(outArgs);
            });
        }).then((res) => {
            const raw = Array.isArray(res) ? res[0] : res;
            const r = typeof raw === 'string' ? raw
                : typeof raw?.unpack === 'function' ? String(raw.unpack())
                : String(raw ?? 'failed: unknown');
            const human = r === 'renewed' ? 'login token renewed'
                : r === 'renewed (browser login)' ? 'token renewed — approve the browser login if it just opened'
                : r === 'not-needed' ? 'token still fresh — renewal not needed'
                : r.startsWith('login already') ? 'login already in progress — approve it in the browser'
                : `renewal failed: ${r.replace(/^failed:\s*/, '')}`;
            this._notify('Wispr dictation', human);
        }).catch((e) => {
            this._notify('Wispr dictation', `renewal failed: ${e.message ?? e}`);
        });
    }

    openPrefs() {
        try {
            // GNOME 45+: shell-owned helper builds the proper prefs context
            Main.extensionManager.openExtensionPreferences(this.uuid);
        } catch (e) {
            // older fallback: spawn the app (harmless double-safety)
            try {
                Gio.Subprocess.new(['gnome-extensions-app'], Gio.SubprocessFlags.NONE);
            } catch (e2) {
                this._notify('Wispr dictation', 'open Preferences from the Extensions app');
            }
        }
    }

    restartDaemon() {
        try {
            const sub = Gio.Subprocess.new(
                ['systemctl', '--user', 'restart', 'wispr-cleanroom.service'],
                Gio.SubprocessFlags.NONE);
            sub.wait_async(null, (s, r) => {
                try {
                    const ok = s.wait_finish(r);
                    this._notify('Wispr dictation', ok && !s.get_if_signaled()
                        ? 'daemon restarted'
                        : 'restart failed — is the systemd unit installed? (scripts/install-desktop.sh)');
                } catch (e) {
                    this._notify('Wispr dictation', `restart failed: ${e.message}`);
                }
            });
        } catch (e) {
            this._notify('Wispr dictation',
                `restart failed: ${e.message} — manual: systemctl --user restart wispr-cleanroom`);
        }
    }

    viewLogs() {
        // open a terminal window tailing the daemon journal
        const candidates = [
            ['gnome-terminal', '--', 'bash', '-lc',
                'journalctl --user -u wispr-cleanroom -f 2>&1 | less +F'],
            ['x-terminal-emulator', '-e',
                'bash -lc "journalctl --user -u wispr-cleanroom -f 2>&1 | less +F"'],
        ];
        for (const argv of candidates) {
            try {
                Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
                return;
            } catch (e) { /* try the next terminal */ }
        }
        this._notify('Wispr dictation',
            'no terminal found — run: journalctl --user -u wispr-cleanroom -f');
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
        this._mode = String(state);
        this._refreshIndicator();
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
        if (String(text).length > 8192) { this._log(`paste truncated to 8 KiB (audit C5)`); text = String(text).slice(0, 8192); }
        // PRIMARY: ydotool type — real key events, no clipboard involvement,
        // identical UX to Wispr Flow (text appears at cursor, clipboard
        // untouched). Clipboard+Ctrl+V remains the fallback path.
        this._typeWithYdotool(text).then((ok) => {
            if (ok) return;
            this._log('ydotool typing unavailable — falling back to clipboard paste');
            this._pasteViaClipboard(text);
        }).catch((e) => {
            this._log(`ydotool typing failed: ${e.message ?? e} — clipboard fallback`);
            this._pasteViaClipboard(text);
        });
    }

    /** Type text via `ydotool type` (uinput events). Resolves true if typed. */
    _typeWithYdotool(text) {
        // ydotool v0.2+: 'type -- TEXT'; Ubuntu's 0.1.8: 'type TEXT' (the
        // '--' is treated as a literal arg and nothing is typed). Try both.
        const safe = sanitizeForTyping(text);
        const attempt = (args) => new Promise((resolve) => {
            try {
                const sub = Gio.Subprocess.new(
                    ['ydotool', ...args],
                    Gio.SubprocessFlags.STDERR_PIPE);
                sub.wait_check_async(null, (proc, res) => {
                    try { resolve(proc.wait_check_finish(res)); }
                    catch (e) { resolve(false); }
                });
            } catch (e) { resolve(false); }
        });
        // audit C3: never drop the '--' terminator — a transcript starting
        // with '-' could be flag-parsed by ydotool. If the guarded form
        // fails, prepend a space so the text can never begin with '-'.
        const guarded = safe.startsWith('-') ? ' ' + safe : safe;
        return attempt(['type', '--', guarded]).then((ok) => {
            if (ok) { this._log(`typed ${safe.length} chars via ydotool (v2 syntax)`); return true; }
            return attempt(['type', '--', ' ' + guarded]).then((ok2) => {
                if (ok2) this._log(`typed ${safe.length} chars via ydotool (0.1.8 syntax)`);
                else this._log('ydotool type failed both syntaxes');
                return ok2;
            });
        });
    }

    _pasteViaClipboard(text) {
        try {
            const clipboard = St.Clipboard.get_default();
            clipboard.get_text(St.ClipboardType.CLIPBOARD, (cb, saved) => {
                this._savedClip = saved ?? '';
                clipboard.set_text(St.ClipboardType.CLIPBOARD, sanitizeForTyping(text));
                // set_text is asynchronous — give it a beat to propagate to
                // the clipboard manager BEFORE synthesizing the paste,
                // otherwise Ctrl+V reads the OLD clipboard content (Melvin
                // saw the stale '2442' pid pasted instead of the transcript).
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, PASTE_DELAY_MS, () => {
                    // ground truth: what does the clipboard actually hold now?
                    clipboard.get_text(St.ClipboardType.CLIPBOARD, (cb2, now) => {
                        this._log(`clipboard now: ${JSON.stringify(String(now ?? '').slice(0, 60))}`);
                    });
                    this._synthesizeCtrlV();
                    // restore AFTER the paste event has been delivered AND
                    // the app has read the clipboard.
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLIPBOARD_RESTORE_MS, () => {
                        // audit C11: restore ONLY if the clipboard still holds
                        // what we set — never clobber a copy the user made
                        // during the paste window.
                        clipboard.get_text(St.ClipboardType.CLIPBOARD, (cb3, cur) => {
                            if (String(cur ?? '') === String(sanitizeForTyping(text))) {
                                clipboard.set_text(St.ClipboardType.CLIPBOARD, this._savedClip ?? '');
                            } else {
                                this._log('clipboard changed during paste — leaving it alone');
                            }
                        });
                        return GLib.SOURCE_REMOVE;
                    });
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
            const source = new MessageTray.Source({
                title: 'wispr-cleanroom',
                iconName: 'audio-input-microphone-symbolic',
            });
            Main.messageTray.add(source);
            const n = new MessageTray.Notification({
                source,
                title,
                body,
                isTransient: true,
            });
            source.addNotification(n);
        } catch (err) {
            this._log(`notification failed: ${err}`);
        }
    }
}
