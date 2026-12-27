/** What the name of a file says about it, before and after it is read. */
import type { Arch, FileInfo, Os, PackageKind } from "../../types/apps.ts";

const endings: [RegExp, PackageKind][] = [
  [/\.exe$/, "exe"],
  [/\.msi$/, "msi"],
  [/\.(msix|msixbundle)$/, "msix"],
  [/\.(appx|appxbundle)$/, "appx"],
  [/\.zip$/, "zip"],
  [/\.(tar|tar\.gz|tgz|tar\.xz|txz|tar\.zst|tar\.bz2|tbz2)$/, "tar"],
  [/\.deb$/, "deb"],
  [/\.rpm$/, "rpm"],
  [/\.appimage$/, "appimage"],
  [/\.flatpak$/, "flatpak"],
  [/\.snap$/, "snap"],
  [/\.apk$/, "apk"],
  [/\.apks$/, "apks"],
  [/\.xapk$/, "xapk"],
  [/\.apkm$/, "apkm"],
  [/\.aab$/, "aab"],
];

const word = (words: string) =>
  new RegExp(`(^|[^a-z0-9])(${words})($|[^a-z0-9])`);

const macName = word("mac|macos|macosx|osx|darwin|apple|ios");
const windowsName = word("win|windows|win32|win64|msvc|mingw|mingw32|mingw64");
const linuxName = /linux|ubuntu|debian|fedora|appimage|(^|[-_.])gnu([-_.]|$)/;
const androidName = word("android");
const otherOs = word("freebsd|openbsd|netbsd|dragonfly|solaris|illumos|aix");

/** Files that come with a release and are not the app. */
const besides =
  /\.(sha1|sha224|sha256|sha384|sha512|md5|b2sum|sha1sum|sha256sum|sha512sum|sig|sign|asc|gpg|pem|crt|cer|pub|minisig|sigstore|bundle|jsonl|json|yml|yaml|xml|txt|md|html|pdf|blockmap|zsync|delta|msp|mar|nupkg|pdb|sym|spdx|cdx|log|torrent|metalink|intoto|digest|ddeb|rb)$/;
const besidesName =
  /(^|[-_.])(sha\d*sums?|checksums?|releases|latest)($|[-_.]txt$)|^releases$|checksums|sha256sums|sha512sums/;
const debugName =
  /dbgsym|debuginfo|debugsource|proguard|mappings?\.|pdbs|dbsym|debug[-_]?symbols|[-_.]symbols[-_.]/;
const sourceName =
  /(^|[-_.])(src|source|sources|vendor|vendored|full-source)([-_.]|$)/;

/** A name of a release file that is not something to install. */
export function isBeside(name: string): boolean {
  const lower = name.toLowerCase();
  if (besides.test(lower) || debugName.test(lower)) return true;
  if (besidesName.test(lower)) return true;
  // Source archives. An app can have "source" in its name, a package can't be one.
  if (/\.(zip|tar\.\w+|tgz|tar)$/.test(lower)) {
    const stem = lower.replace(/\.(zip|tar(\.\w+)?|tgz)$/, "");
    // Web files of an app that has its own package.
    return sourceName.test(stem) || /[-_.]frontend[-_.]/.test(stem);
  }
  return false;
}

export function kindOfName(name: string): PackageKind {
  const lower = name.toLowerCase();
  if (isBeside(lower)) return "other";
  const found = endings.find(([ending]) => ending.test(lower));
  if (found) return found[1];
  // A program without an ending, like tool_linux_amd64.
  const bareName = !/\.[a-z][a-z0-9]{0,7}$/.test(lower);
  if (bareName && (linuxName.test(lower) || windowsName.test(lower))) {
    return "binary";
  }
  return "other";
}

function osOfName(lower: string, kind: PackageKind): Os | null {
  switch (kind) {
    case "exe":
    case "msi":
    case "msix":
    case "appx":
      return "windows";
    case "deb":
    case "rpm":
    case "appimage":
    case "flatpak":
    case "snap":
      return "linux";
    case "apk":
    case "apks":
    case "xapk":
    case "apkm":
    case "aab":
      return "android";
  }
  if (/\.(dmg|pkg|ipa)$/.test(lower) || macName.test(lower)) return "macos";
  if (otherOs.test(lower)) return "other";
  if (androidName.test(lower)) return "android";
  if (windowsName.test(lower)) return "windows";
  if (linuxName.test(lower)) return "linux";
  return null;
}

export function archOfName(name: string): Arch | null {
  const lower = name.toLowerCase();
  if (
    word(
      "riscv64|riscv|ppc64le|ppc64|s390x|mips|mipsle|mips64|mips64le|loongarch64|loong64|sparc64",
    ).test(lower)
  ) {
    return "other";
  }
  if (
    /x86[-_]64|amd64|(^|[^a-z0-9])x64|win64|[^a-z0-9]64[-_]?bit/.test(lower)
  ) {
    return "x86_64";
  }
  if (/arm64|aarch64|armv8/.test(lower)) return "arm64";
  if (/armv[567]|armhf|armel|arm32|armeabi/.test(lower)) return "arm";
  if (word("arm").test(lower)) return "arm";
  if (word("universal|noarch|all|any|fat").test(lower)) return "universal";
  if (word("i386|i486|i586|i686|x86|ia32|x32|win32|386|32bit").test(lower)) {
    // "app-win32-x64" is caught above, so this is really 32 bit.
    return "x86";
  }
  return null;
}

/** What is known from the name alone. Reading the file fills in the rest. */
export function infoFromName(name: string): FileInfo {
  const lower = name.toLowerCase();
  const kind = kindOfName(name);
  return {
    kind,
    installer: null,
    os: kind === "other" ? null : osOfName(lower, kind),
    arch: archOfName(lower),
    name: null,
    identifier: null,
    version: null,
    minOs: null,
  };
}

/**
 * The name with every version number swapped for a star, so the same file of
 * the next version has the same pattern.
 */
export function patternOfName(name: string, version?: string | null): string {
  let pattern = name.toLowerCase().replaceAll("*", "");
  const bare = version?.toLowerCase().replace(/^v/, "");
  if (bare && bare.length > 2) pattern = pattern.replaceAll(bare, "*");
  return pattern
    .replace(
      /(?<![a-z0-9])v?\d+(\.\d+)+(-?(alpha|beta|rc|pre|dev|nightly)\.?\d*)?/g,
      "*",
    )
    .replace(/(?<=[a-z])\d+(\.\d+)+/g, "*")
    .replace(/\+\d+/g, "+*")
    .replace(/(?<![a-z0-9])\d{6,}(?![a-z0-9])/g, "*")
    .replace(/(?<=[-_])(?<!x86[-_])\d{1,5}(?=[-_])/g, "*")
    .replace(/\*([._+-]?\*)+/g, "*");
}

/** Whether a name fits a pattern with stars. */
export function fitsPattern(name: string, pattern: string): boolean {
  const lower = name.toLowerCase();
  const parts = pattern.split("*");
  if (parts.length === 1) return lower === pattern;
  const first = parts[0] ?? "";
  const last = parts.at(-1) ?? "";
  if (!lower.startsWith(first) || !lower.endsWith(last)) return false;
  let at = first.length;
  const end = lower.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const found = lower.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return at <= end;
}

/** Words in a file name that say nothing about which app it is. */
const generic = new Set(
  `app apps release releases debug signed unsigned setup install installer
  portable download build package bin binary dist latest stable final win
  windows win32 win64 linux android mac macos osx darwin apple x86 x64 amd64
  arm arm64 aarch64 armhf armv7 armv7a armv8 universal all noarch i386 i686
  86 64 32 bit bits v8a v7a unknown pc msvc gnu musl appimage deb rpm apk exe
  msi debian ubuntu fedora gtk qt nsis`.split(/\s+/),
);

/**
 * The part of a file name that names the app, so builds of one app are found
 * again. Null when the name says nothing.
 */
export function appStem(name: string): string | null {
  const words = name
    .replace(
      /\.(tar\.\w+|exe|msi|msix\w*|appx\w*|zip|tgz|deb|rpm|appimage|flatpak|snap|apk|apks|xapk|apkm|aab)$/i,
      "",
    )
    // Versions.
    .replace(
      /(?<![a-zA-Z\d])v?\d+([._]\d+)+([-.]?(alpha|beta|rc)\.?\d*)?/g,
      " ",
    )
    .split(/[-_.\s+()]+/)
    .filter((word) => word && !/^v?\d+$/.test(word))
    .filter(
      (word) => !generic.has(word.toLowerCase()) && !/^fc\d+$/.test(word),
    );
  return words.length > 0 ? words.join("-").slice(0, 100) : null;
}

/** A version written in a file name. */
export const versionOfName = (name: string): string | null =>
  /(?<![a-zA-Z\d.])v?(\d+(\.\d+){1,3})(?!\d)/.exec(name)?.[1] ?? null;
