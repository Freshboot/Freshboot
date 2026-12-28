/**
 * What the demo installers with everything do, and what they leave when they are
 * uninstalled. A line has the section, the change, the name and the marks.
 */
interface Known {
  file: string;
  installed: string[];
  left: string[];
}

const folder = "C:\\Program Files\\Freshboot Demo";
const leftOnWindows = [
  "files added C:\\ProgramData\\Freshboot Demo\\install.log",
  "files added C:\\Users\\User\\AppData\\Roaming\\Freshboot Demo\\settings.json",
  "folders added C:\\ProgramData\\Freshboot Demo",
  "folders added C:\\Users\\User\\AppData\\Roaming\\Freshboot Demo",
  "settings added Software\\Freshboot Demo\\InstallId",
];

const linux = (file: string, certificate: string): Known => ({
  file,
  installed: [
    "programs added freshboot-demo",
    "services added freshboot-demo.service starts_by_itself runs_as_system",
    "startup added /etc/xdg/autostart/freshboot-demo.desktop starts_by_itself",
    "tasks added /etc/cron.d/freshboot-demo starts_by_itself runs_as_system",
    "environment added FRESHBOOT_DEMO",
    `certificates added ${certificate} certificate`,
    "handlers added x-scheme-handler/freshboot-demo",
    "accounts added freshboot-demo",
    "files added /etc/cron.d/freshboot-demo",
    "files added /etc/profile.d/freshboot-demo.sh",
    "files added /etc/systemd/system/multi-user.target.wants/freshboot-demo.service",
    "files added /etc/xdg/autostart/freshboot-demo.desktop",
    "files added /usr/bin/freshboot-demo",
    "files added /usr/lib/systemd/system/freshboot-demo.service",
    "files added /usr/libexec/freshboot-demo-helper setuid",
    "files added /usr/share/applications/freshboot-demo.desktop",
    `files added ${certificate}`,
    "files added /var/log/freshboot-demo.log",
  ],
  left: ["files added /var/log/freshboot-demo.log"],
});

export const known: Record<string, Known> = {
  "windows-11": {
    file: "demo-more-setup.exe",
    installed: [
      "programs added Freshboot Demo",
      "services added FreshbootDemo starts_by_itself runs_as_system",
      "startup added Freshboot Demo starts_by_itself",
      "tasks added \\Freshboot Demo starts_by_itself runs_as_system",
      "environment changed Path path",
      "environment added FRESHBOOT_DEMO",
      "firewall added Freshboot Demo firewall_port",
      "certificates added Freshboot Demo certificate",
      "handlers added .fbdemo",
      "handlers added freshboot-demo:",
      `files added ${folder}\\demo.cer`,
      `files added ${folder}\\demo.exe`,
      `files added ${folder}\\uninstall.exe`,
      "files added C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Freshboot Demo.lnk",
      `folders added ${folder}`,
      ...leftOnWindows,
    ],
    left: leftOnWindows,
  },
  "debian-13": linux(
    "demo-more.deb",
    "/usr/local/share/ca-certificates/freshboot-demo.crt",
  ),
  "ubuntu-26.04": linux(
    "demo-more.deb",
    "/usr/local/share/ca-certificates/freshboot-demo.crt",
  ),
  "fedora-45": linux(
    "demo-more.rpm",
    "/etc/pki/ca-trust/source/anchors/freshboot-demo.crt",
  ),
};

/** Real apps, to see that nothing of the system is left in their lists. */
export const large: Record<string, string> = {
  "windows-11": "VSCodiumUserSetup-x64-1.143.17232.exe",
  "debian-13": "codium_1.143.17232_amd64.deb",
  "ubuntu-26.04": "codium_1.143.17232_amd64.deb",
  "fedora-45": "codium-1.143.17232-el8.x86_64.rpm",
};
