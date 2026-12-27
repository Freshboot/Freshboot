// GNOME gives programs no way to see windows of others or to use the clipboard
// in the background, or to type. This answers freshboot-helper on the session bus.
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Meta from "gi://Meta";
import St from "gi://St";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

const description = `<node><interface name="site.freshboot.Helper">
  <method name="Windows"><arg type="s" direction="out"/></method>
  <method name="GetClipboard"><arg type="s" direction="out"/></method>
  <method name="SetClipboard"><arg type="s" direction="in"/></method>
  <method name="Type"><arg type="s" direction="in"/><arg type="b" direction="out"/></method>
</interface></node>`;

const kinds = [
  Meta.WindowType.NORMAL,
  Meta.WindowType.DIALOG,
  Meta.WindowType.MODAL_DIALOG,
  Meta.WindowType.UTILITY,
  Meta.WindowType.SPLASHSCREEN,
];

export default class HelperExtension extends Extension {
  enable() {
    this._object = Gio.DBusExportedObject.wrapJSObject(description, this);
    this._object.export(Gio.DBus.session, "/site/freshboot/Helper");
  }

  disable() {
    this._object.unexport();
    this._object = null;
  }

  Windows() {
    const windows = global
      .get_window_actors()
      .map((actor) => actor.meta_window)
      .filter((window) => window && kinds.includes(window.get_window_type()))
      .map((window) => {
        const { width, height } = window.get_frame_rect();
        return {
          id: String(window.get_id()),
          title: window.get_title() ?? "",
          program: window.get_wm_class() ?? "",
          process: Math.max(0, window.get_pid()),
          width,
          height,
          visible: !window.minimized && !window.is_hidden(),
        };
      });
    return JSON.stringify(windows);
  }

  GetClipboardAsync(_params, invocation) {
    St.Clipboard.get_default().get_text(
      St.ClipboardType.CLIPBOARD,
      (_clipboard, text) =>
        invocation.return_value(new GLib.Variant("(s)", [text ?? ""])),
    );
  }

  SetClipboard(text) {
    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
  }

  // Virtual keys only have the characters of the layout, so the text goes the
  // way an input method sends it. False when the focus is on something that
  // takes none, like programs for X11.
  Type(text) {
    if (!Main.inputMethod.currentFocus) return false;
    Main.inputMethod.commit(text);
    return true;
  }
}
