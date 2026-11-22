// wispr-cleanroom extension preferences (GNOME 45+, ESM).
// Lets the user change the toggle-dictation accelerator with a key-chooser
// widget (more reliable than Settings > Keyboard > Custom Shortcuts for
// extension keybindings, which needs a manual extra step).

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/shell/extensions/extension.js';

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

        window.add(page);
    }
}
