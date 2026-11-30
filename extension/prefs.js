// wispr-cleanroom extension preferences (GNOME 45+, ESM).
// Lets the user change the toggle-dictation accelerator with a key-chooser
// widget (more reliable than Settings > Keyboard > Custom Shortcuts for
// extension keybindings, which needs a manual extra step).

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class WisprCleanroomPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(480, 240);

        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: 'Dictation shortcut',
            description: 'Press once to start recording, again to stop and paste.',
        });
        page.add(group);

        const row = new Adw.ActionRow({
            title: 'Toggle dictation',
            subtitle: 'Also changeable via `gsettings set org.gnome.shell.extensions.wisprcleanroom toggle-dictation "[\'<Control><Alt>space\']"`',
        });
        group.add(row);

        const button = new Gtk.Button({
            label: 'Change…',
            valign: Gtk.Align.CENTER,
        });
        button.connect('clicked', () => {
            const dialog = new Gtk.Dialog({
                title: 'Press the new shortcut',
                transient_for: window,
                modal: true,
            });
            const label = new Gtk.Label({ label: 'Press the new shortcut…' });
            dialog.get_content_area().append(label);
            const controller = new Gtk.EventControllerKey();
            dialog.get_content_area().add_controller(controller);

            controller.connect('key-pressed', (_c, keyval, keycode, state) => {
                const mods = state & Gtk.accelerator_get_default_mod_mask();
                if (mods === 0 && (keyval === Gdk.KEY_Escape)) {
                    dialog.close();
                    return true;
                }
                if (mods === 0 && keyval === Gdk.KEY_BackSpace) {
                    // backspace clears the binding (GNOME convention)
                    settings.set_strv('toggle-dictation', []);
                    row.subtitle = 'disabled — press Change… to set a new one';
                    dialog.close();
                    return true;
                }
                const accel = Gtk.accelerator_name_with_keycode(
                    null, keyval, keycode, mods);
                if (accel === null || accel === 'None')
                    return false;
                settings.set_strv('toggle-dictation', [accel]);
                row.subtitle = accel;
                dialog.close();
                return true;
            });
            dialog.present();
        });

        const current = settings.get_strv('toggle-dictation')[0] ?? 'not set';
        row.subtitle = current;
        row.add_suffix(button);
        row.activatable_widget = button;

        // --- recording pill (M5) ---
        const pillGroup = new Adw.PreferencesGroup({
            title: 'Recording pill',
            description: 'A small always-on-top pill with a live waveform while dictating.',
        });
        const pillRow = new Adw.SwitchRow({
            title: 'Show the recording pill',
            subtitle: 'Disable with: gsettings set org.gnome.shell.extensions.wisprcleanroom show-pill false',
            active: settings.get_boolean('show-pill'),
        });
        pillRow.connect('notify::active', () => {
            settings.set_boolean('show-pill', pillRow.active);
        });
        pillGroup.add(pillRow);
        const posRow = new Adw.ComboRow({
            title: 'Pill position',
            model: new Gtk.StringList({ strings: ['bottom-center', 'top-center'] }),
        });
        posRow.set_selected(settings.get_string('pill-position') === 'top-center' ? 1 : 0);
        posRow.connect('notify::selected', () => {
            settings.set_string('pill-position', posRow.selected === 1 ? 'top-center' : 'bottom-center');
        });
        pillGroup.add(posRow);
        page.add(pillGroup);

        // --- diagnostics (M7): daemon/token status via the session bus ---
        const diagGroup = new Adw.PreferencesGroup({
            title: 'Diagnostics',
            description: 'Live status from the wispr-cleanroom daemon over the session bus.',
        });
        const statusRow = new Adw.ActionRow({ title: 'Daemon' });
        const statusValue = new Gtk.Label({ label: 'checking…', valign: Gtk.Align.CENTER });
        statusRow.add_suffix(statusValue);
        diagGroup.add(statusRow);

        const tokenRow = new Adw.ActionRow({ title: 'Login token' });
        const tokenValue = new Gtk.Label({ label: 'checking…', valign: Gtk.Align.CENTER });
        tokenRow.add_suffix(tokenValue);
        const renewBtn = new Gtk.Button({ label: 'Renew now', valign: Gtk.Align.CENTER });
        tokenRow.add_suffix(renewBtn);
        diagGroup.add(tokenRow);

        renewBtn.connect('clicked', () => {
            renewBtn.sensitive = false;
            const p = this._diagCall('RenewToken', 's');
            p.then((r) => {
                tokenValue.label = r === 'renewed' ? 'renewed ✓'
                    : r === 'renewed (browser login)' ? 'renewed via browser ✓'
                    : r.startsWith('login already') ? 'login already in progress — approve in browser'
                    : r === 'not-needed' ? 'still fresh — no renewal needed'
                    : r.startsWith('failed') ? r : r;
                refresh();
            }).catch((e) => { tokenValue.label = String(e.message ?? e); })
              .finally(() => { renewBtn.sensitive = true; });
        });

        // session-bus helper: call a daemon method via gdbus (prefs process
        // has no GDBusProxy convenience here; gdbus is always present on GNOME)
        this._diagCall = (method, retType) => new Promise((resolve, reject) => {
            const proc = Gio.Subprocess.new(
                ['gdbus', 'call', '--session', '--dest', 'dev.bravix.WisprCleanroom',
                 '--object-path', '/dev/bravix/WisprCleanroom',
                 '--method', `dev.bravix.WisprCleanroom.${method}`],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p2, res) => {
                try {
                    const [ok, stdout, stderr] = p2.communicate_utf8_finish(res);
                    if (!ok) return reject(new Error(stderr?.trim() || 'gdbus failed'));
                    if (retType === 's') {
                        const m = /\('(.*)'\)/s.exec(stdout);
                        resolve(m ? m[1] : stdout.trim());
                    } else {
                        resolve(stdout.trim());
                    }
                } catch (e) { reject(e); }
            });
        });

        let diagTimer = null;
        const refresh = () => {
            this._diagCall('TokenInfo', 's').then((info) => {
                const parts = info.split(' ');
                const state = parts[0] ?? 'none';
                const expiry = parts[1] ?? '';
                const email = parts.slice(2).join(' ');
                const when = Number.isFinite(Date.parse(expiry))
                    ? new Date(expiry).toLocaleDateString() : 'unknown expiry';
                statusValue.label = 'running ✓';
                tokenValue.label = info === 'none'
                    ? 'none — run `node src/cli.js login`'
                    : `${state}, expires ${when}${email ? ` · ${email}` : ''}`;
            }).catch(() => {
                statusValue.label = 'not running ✗';
                tokenValue.label = '—';
            });
        };
        refresh();
        diagTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => { refresh(); return GLib.SOURCE_CONTINUE; });
        window.connect('close-request', () => {
            if (diagTimer) { GLib.source_remove(diagTimer); diagTimer = null; }
            return false;
        });
        diagGroup.description = 'Refreshes every 10 s while this window is open.';
        page.add(diagGroup);

        window.add(page);
    }
}
