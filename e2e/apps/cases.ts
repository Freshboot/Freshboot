import type { InstallMode } from "../../src/types/host-protocol.ts";
import type { MachineStateName } from "../../src/types/machines.ts";

/** One app on one system, and what has to come out. */
export interface Case {
  name: string;
  system: string;
  /** A download of files.ts, or a program of programs/build.sh. */
  file?: string;
  url?: string;
  /** Takes the file although it does not match the system. */
  pick?: boolean;
  /** Install for me when it is missing. */
  mode?: InstallMode;
  wants: MachineStateName;
  /** The title of the window that has to be seen. */
  window?: RegExp;
  /** The sentence a person reads. */
  says?: RegExp;
  /** One of the lines under it. */
  line?: RegExp;
  /** What has to come after it was open. */
  later?: { wants: MachineStateName; says: RegExp };
  /** Goes through the installer with Enter, after this key, until it installed this. */
  click?: { first: string; installs: RegExp };
  /** Uninstalls the app with this name at the end. */
  uninstall?: RegExp;
}

const windows = (one: Omit<Case, "system">): Case => ({
  system: "windows-11",
  ...one,
});
const linux =
  (system: string) =>
  (one: Omit<Case, "system">): Case => ({
    system,
    ...one,
  });
const debian = linux("debian-13");
const ubuntu = linux("ubuntu-26.04");
const fedora = linux("fedora-45");
const android = (one: Omit<Case, "system">): Case => ({
  system: "android-17-phone",
  ...one,
});
const demo = /^Freshboot Demo$/;

export const cases: Case[] = [
  windows({
    name: "NSIS of an Electron app",
    file: "Joplin-Setup-3.7.27.exe",
    wants: "opened",
    window: /Joplin/,
    uninstall: /Joplin/,
  }),
  windows({
    name: "NSIS",
    file: "npp.8.9.9.1.Installer.x64.exe",
    wants: "opened",
    window: /Notepad\+\+/,
    uninstall: /Notepad\+\+/,
  }),
  windows({
    name: "Inno",
    file: "VSCodiumUserSetup-x64-1.143.17232.exe",
    wants: "opened",
    window: /VSCodium/,
    uninstall: /VSCodium/,
  }),
  windows({
    name: "MSI",
    file: "7z2606-x64.msi",
    wants: "opened",
    window: /7-Zip/,
    uninstall: /7-Zip/,
  }),
  windows({
    name: "WiX bundle",
    file: "python-3.14.11-amd64.exe",
    wants: "opened",
    window: /Python|IDLE/,
  }),
  windows({
    name: "Squirrel",
    file: "Etcher-2.1.12.Setup.exe",
    wants: "opened",
    window: /etcher/i,
  }),
  windows({
    name: "MSIX",
    file: "PowerShell-7.7.1.msixbundle",
    wants: "opened",
    window: /PowerShell|pwsh/,
    uninstall: /PowerShell/,
  }),
  windows({
    name: "MSIX without a trusted signature",
    file: "LosslessCut-win-x64-DONT-USE-THIS-FILE.appx",
    wants: "failed",
    says: /signed|certificate/,
  }),
  windows({
    name: "plain exe",
    file: "putty.exe",
    wants: "opened",
    window: /PuTTY/,
  }),
  windows({
    name: ".NET app without its runtime",
    file: "ILSpy_windows_11.3.0.10298-x64.zip",
    wants: "failed",
    says: /\.NET/,
  }),
  windows({
    name: "web address",
    url: "https://example.com/",
    wants: "opened",
    window: /Example Domain/,
  }),
  windows({
    name: "web address that is not there",
    url: "https://freshboot.invalid/",
    wants: "failed",
    says: /name|address/i,
  }),
  windows({
    name: "by hand",
    file: "demo-setup.exe",
    mode: "manual",
    wants: "ready",
    says: /installer is open/,
    // From Cancel to Run in the warning of Windows.
    click: { first: "ArrowLeft", installs: demo },
  }),
  windows({
    name: "only the file",
    file: "demo-setup.exe",
    mode: "copy",
    wants: "ready",
    says: /on the desktop/,
  }),
  windows({
    name: "installer that fails with a code",
    file: "demo-fails-setup.exe",
    wants: "failed",
    says: /exit code 42/,
  }),
  windows({
    name: "MSI with a step that fails",
    file: "demo-fails.msi",
    wants: "failed",
    says: /1603/,
    line: /1722|SetUpDemo/,
  }),
  windows({
    name: "installer that waits for a click",
    file: "demo-waits-setup.exe",
    wants: "failed",
    says: /waits for a click/,
  }),
  windows({
    name: "installer nobody knows",
    file: "demo-own-setup.exe",
    wants: "ready",
    says: /does not know this installer/,
  }),
  windows({
    name: "app without a window",
    file: "demo-no-window.exe",
    wants: "no_window",
    says: /no window/,
  }),
  windows({
    name: "app that ends right away",
    // What a program with windows prints goes nowhere on Windows.
    file: "demo-ends.exe",
    wants: "failed",
    says: /exit code 3/,
  }),
  windows({
    name: "app that crashes at start",
    file: "demo-crash.exe",
    wants: "failed",
    says: /crashed/,
  }),
  windows({
    name: "app that crashes after a minute",
    file: "demo-crash-later.exe",
    wants: "opened",
    window: demo,
    later: { wants: "failed", says: /crashed/ },
  }),

  debian({
    name: "deb",
    file: "codium_1.143.17232_amd64.deb",
    wants: "opened",
    window: /VSCodium/,
    uninstall: /VSCodium/,
  }),
  debian({
    name: "deb that needs a package Debian does not have any more",
    file: "pot_3.0.7_amd64.deb",
    wants: "failed",
    says: /libwebkit2gtk-4\.0-37/,
  }),
  debian({
    name: "deb with a missing package",
    file: "demo-missing.deb",
    wants: "failed",
    says: /libfreshboot-nowhere2 \(>= 2\.0\)/,
  }),
  debian({
    name: "archive",
    file: "demo-portable.tar.gz",
    wants: "opened",
    window: demo,
  }),
  debian({
    name: "AppImage",
    file: "Joplin-3.7.27.AppImage",
    wants: "opened",
    window: /Joplin/,
  }),
  debian({
    name: "flatpak",
    file: "rustdesk-1.5.5-x86_64.flatpak",
    wants: "failed",
    says: /Flatpak|runtime/,
  }),
  debian({
    name: "web address",
    url: "https://example.com/",
    wants: "opened",
    window: /Example Domain/,
  }),
  debian({
    name: "by hand",
    file: "demo.deb",
    mode: "manual",
    wants: "ready",
    says: /file is open/,
  }),
  debian({
    name: "app without a window",
    file: "demo-no-window.deb",
    wants: "no_window",
    says: /no window/,
    uninstall: demo,
  }),
  debian({
    name: "app that ends right away",
    file: "demo-ends.deb",
    wants: "failed",
    says: /exit code 3/,
    line: /settings\.json is missing/,
  }),
  debian({
    name: "app that crashes at start",
    file: "demo-crash.deb",
    wants: "failed",
    says: /crashed/,
  }),
  debian({
    name: "app that crashes after a minute",
    file: "demo-crash-later.deb",
    wants: "opened",
    window: demo,
    later: { wants: "failed", says: /crashed/ },
  }),

  ubuntu({
    name: "deb",
    file: "demo.deb",
    wants: "opened",
    window: demo,
    uninstall: demo,
  }),
  ubuntu({
    name: "snap",
    file: "bit-bitwarden_2026.11.2_amd64.snap",
    wants: "opened",
    window: /Bitwarden/i,
    uninstall: /Bitwarden/i,
  }),
  ubuntu({
    name: "AppImage",
    file: "Joplin-3.7.27.AppImage",
    wants: "opened",
    window: /Joplin/,
  }),

  fedora({
    name: "rpm",
    file: "codium-1.143.17232-el8.x86_64.rpm",
    wants: "opened",
    window: /VSCodium/,
    uninstall: /VSCodium/,
  }),
  fedora({
    name: "rpm with a missing package",
    file: "demo-missing.rpm",
    wants: "failed",
    says: /libfreshboot-nowhere\.so\.2/,
  }),
  fedora({
    name: "AppImage",
    file: "Joplin-3.7.27.AppImage",
    wants: "opened",
    window: /Joplin/,
  }),
  fedora({
    name: "AppImage with a missing library",
    file: "KeePassXC-2.8.0-x86_64.AppImage",
    wants: "failed",
    says: /libcrypto\.so\.3/,
  }),
  fedora({
    name: "flatpak without a source for its runtime",
    file: "rustdesk-1.5.5-x86_64.flatpak",
    wants: "failed",
    says: /org\.freedesktop\.Platform.*Flathub/,
  }),

  android({
    name: "APK",
    file: "normal.apk",
    wants: "opened",
    window: /./,
    uninstall: /./,
  }),
  android({
    // The phones translate it.
    name: "APK only for 64 bit ARM",
    file: "arm-only.apk",
    wants: "opened",
    window: /VLC/,
  }),
  android({
    name: "APK for another processor",
    file: "VLC-Android-3.7.1-armeabi-v7a.apk",
    pick: true,
    wants: "failed",
    says: /processor/,
  }),
  android({
    name: "split APK",
    file: "split.apks",
    wants: "opened",
    window: /./,
  }),
];
