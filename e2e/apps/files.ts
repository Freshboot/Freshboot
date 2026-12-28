import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";

const github = (repo: string, tag: string, name: string) =>
  `https://github.com/${repo}/releases/download/${tag}/${name}`;

/** The public apps with where they come from. */
const downloads: Record<string, { url?: string; sha256: string }> = {
  "7z2606-x64.msi": {
    url: github("ip7z/7zip", "26.06", "7z2606-x64.msi"),
    sha256: "6dc822569e777d9a3ecd5ffcbc22b55600af87e6c5d9810a64e8566cf5a4af9f",
  },
  "Etcher-2.1.12.Setup.exe": {
    url: github("balena-io/etcher", "v2.1.12", "Etcher-2.1.12.Setup.exe"),
    sha256: "6d05593b1b08ae886ff85c4bb70db494d7c628538b18aecd54a436fcb19c078e",
  },
  "ILSpy_windows_11.3.0.10298-x64.zip": {
    url: github(
      "icsharpcode/ILSpy",
      "v11.3",
      "ILSpy_windows_11.3.0.10298-x64.zip",
    ),
    sha256: "dc61dea1bc2569416500ef4c2d005d583b41b95388c093446a9dddb2f2eeacd3",
  },
  "Joplin-3.7.27.AppImage": {
    url: github("laurent22/joplin", "v3.7.27", "Joplin-3.7.27.AppImage"),
    sha256: "c015ff90600864ce4498b2a56166a86fbfef1afc5b4e7f0e294f1c9cefc89b57",
  },
  "Joplin-Setup-3.7.27.exe": {
    url: github("laurent22/joplin", "v3.7.27", "Joplin-Setup-3.7.27.exe"),
    sha256: "b05fc4b5655ff0710163901b6753ab2dff85afbbfa95462b447afe0ac995f947",
  },
  "KeePassXC-2.8.0-x86_64.AppImage": {
    url: github(
      "keepassxreboot/keepassxc",
      "2.8.0",
      "KeePassXC-2.8.0-x86_64.AppImage",
    ),
    sha256: "b52889fd627ae7a1c609b91b2526ccd5d847ec6707ac6eb634553186dee4f705",
  },
  "LosslessCut-win-x64-DONT-USE-THIS-FILE.appx": {
    url: github(
      "mifi/lossless-cut",
      "v3.70.3",
      "LosslessCut-win-x64-DONT-USE-THIS-FILE.appx",
    ),
    sha256: "f94efb8f848605e8beaf91c49f75c52ca2c015eb6d3d7f045643187a2ec9ec21",
  },
  "PowerShell-7.7.1.msixbundle": {
    url: github(
      "PowerShell/PowerShell",
      "v7.7.1",
      "PowerShell-7.7.1.msixbundle",
    ),
    sha256: "5e53f222e28bd08af2bd8c9f604cbe626f2452c275a53a6925ea069d5cf2c637",
  },
  "VSCodiumUserSetup-x64-1.143.17232.exe": {
    url: github(
      "VSCodium/vscodium",
      "1.143.17232",
      "VSCodiumUserSetup-x64-1.143.17232.exe",
    ),
    sha256: "969c878c06f823e1e48fbc4c8bc5f8b4e25a303c24bc28d1623a492560b5607e",
  },
  "bit-bitwarden_2026.11.2_amd64.snap": {
    url: github(
      "bitwarden/clients",
      "desktop-v2026.11.2",
      "bit-bitwarden_2026.11.2_amd64.snap",
    ),
    sha256: "3fd0163a42b1beb4821666ae7ceca4cc0bce1afb285f2c5fbb33305c548b2b04",
  },
  "VLC-Android-3.7.1-armeabi-v7a.apk": {
    url: "https://get.videolan.org/vlc-android/3.7.1/VLC-Android-3.7.1-armeabi-v7a.apk",
    sha256: "a6a7f940e4bd190c9a70f3f0dc97c1c402c10200af20edac7a1d452b24abd8a0",
  },
  "arm-only.apk": {
    url: "https://get.videolan.org/vlc-android/3.7.1/VLC-Android-3.7.1-arm64-v8a.apk",
    sha256: "bea9ea0cdecfd8f461ef305d2afe5d1ac1459cfb9156acce2f615788a486de74",
  },
  "codium-1.143.17232-el8.x86_64.rpm": {
    url: github(
      "VSCodium/vscodium",
      "1.143.17232",
      "codium-1.143.17232-el8.x86_64.rpm",
    ),
    sha256: "2e7a6ca072782a22f19deae29d9c6ded3b63c723565264c7d2ea38c295d14323",
  },
  "codium_1.143.17232_amd64.deb": {
    url: github(
      "VSCodium/vscodium",
      "1.143.17232",
      "codium_1.143.17232_amd64.deb",
    ),
    sha256: "988330df203f4d2dbfb9ee0052a0356a27af7c0a2a7ff606424c531ae4a7b538",
  },
  "normal.apk": {
    url: "https://f-droid.org/repo/org.fossify.math_10.apk",
    sha256: "7c5443c22d6d62c67dfe80df33ea9161ff0fa440f92590bcb45d7008b57613ed",
  },
  "npp.8.9.9.1.Installer.x64.exe": {
    url: github(
      "notepad-plus-plus/notepad-plus-plus",
      "v8.9.9.1",
      "npp.8.9.9.1.Installer.x64.exe",
    ),
    sha256: "ce3267f5c4e7e42f847e00f4b20234da6150647203033cdde34a69593efc3152",
  },
  "pot_3.0.7_amd64.deb": {
    url: github("pot-app/pot-desktop", "3.0.7", "pot_3.0.7_amd64.deb"),
    sha256: "6e9ed622a079efcd113c0e28f3f55e5c43b18587acc3fb8f1a6cd076a911b2b7",
  },
  "putty.exe": {
    url: "https://the.earth.li/~sgtatham/putty/0.85/w64/putty.exe",
    sha256: "d01fdb5aae8f112526040a39b0bfb9e27d813003178645e65f8d1cfdb2a26c87",
  },
  "python-3.14.11-amd64.exe": {
    url: "https://www.python.org/ftp/python/3.14.11/python-3.14.11-amd64.exe",
    sha256: "6151191bc5710e215e92edd214056313415330105e563c8028b78054539dabae",
  },
  "rustdesk-1.5.5-x86_64.flatpak": {
    url: github("rustdesk/rustdesk", "1.5.5", "rustdesk-1.5.5-x86_64.flatpak"),
    sha256: "6612654ac2c511ebb0e0893bd232ad0ab1e187a85e6c5751fd913d32c1e8a241",
  },
  // Nobody has split APKs at a fixed address, so this one has to be there.
  "split.apks": {
    sha256: "5aa7b33c73dbad039d0f8f79dfb6ab8a7fe4907994d76da098bcdeec77a831e2",
  },
};

async function hashOf(file: string): Promise<string> {
  const hash = createHash("sha256");
  const input = fs.createReadStream(file).on("data", (part) => {
    hash.update(part);
  });
  await once(input, "end");
  return hash.digest("hex");
}

const checked = new Map<string, Promise<string | null>>();

/** The path of an app, or null when it can't be had. */
export function appFile(folder: string, name: string): Promise<string | null> {
  const file = path.join(folder, name);
  const known = downloads[name];
  if (!known) return Promise.resolve(fs.existsSync(file) ? file : null);
  const get = async () => {
    if (!fs.existsSync(file)) {
      if (!known.url) return null;
      const response = await fetch(known.url);
      if (!response.ok || !response.body) {
        throw new Error(`${known.url} answered ${response.status}`);
      }
      const part = `${file}.part`;
      await fs.promises.writeFile(part, response.body);
      fs.renameSync(part, file);
    }
    if ((await hashOf(file)) !== known.sha256) {
      throw new Error(`${file} is not the file it should be`);
    }
    return file;
  };
  const running = checked.get(name) ?? get();
  checked.set(name, running);
  return running;
}
