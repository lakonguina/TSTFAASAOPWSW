import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

export default class TstFocusBridgeExtension extends Extension {
  #signalId = 0;
  #outDir = '';
  #outFile = '';

  enable() {
    this.#outDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'tstfaasaopwsw']);
    this.#outFile = GLib.build_filenamev([this.#outDir, 'active-window.json']);
    GLib.mkdir_with_parents(this.#outDir, 0o700);
    this.#signalId = global.display.connect('notify::focus-window', () => this.#writeFocused());
    this.#writeFocused();
  }

  disable() {
    if (this.#signalId) {
      global.display.disconnect(this.#signalId);
      this.#signalId = 0;
    }
  }

  #writeFocused() {
    try {
      const win = global.display.focus_window;
      const wmClass = win ? (win.get_wm_class() || win.get_wm_class_instance() || '') : '';
      const payload = JSON.stringify({
        appId: String(wmClass).trim().toLowerCase(),
        appLabel: win ? String(win.get_wm_class() || '').trim() : '',
        tsMs: Date.now(),
      });
      const bytes = new TextEncoder().encode(payload);
      GLib.file_set_contents(this.#outFile, bytes);
    } catch {
      // Ignore transient focus transitions.
    }
  }
}
