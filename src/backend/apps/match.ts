/**
 * Chooses the file of a build for each system and says why. It only looks at
 * what is known about the files, so it works with names before a download and
 * with what was read after it.
 */
import type { Arch, FileInfo, PackageKind, Pick } from "../../types/apps.ts";
import { fitsPattern } from "./classify.ts";

export interface Candidate {
  id: string;
  name: string;
  info: FileInfo;
}

type Family = "windows" | "debian" | "ubuntu" | "fedora" | "android";

function familyOf(system: string): Family | null {
  const [first] = system.split("-");
  return first === "windows" ||
    first === "debian" ||
    first === "ubuntu" ||
    first === "fedora" ||
    first === "android"
    ? first
    : null;
}

/** What every host knows how to build, for choosing before one is connected. */
export const knownSystems = [
  "windows-11",
  "debian-13",
  "ubuntu-26.04",
  "fedora-45",
  "android-16-phone",
  "android-16-tablet",
  "android-17-phone",
  "android-17-tablet",
];

const systemNames: Record<Family, string> = {
  windows: "Windows",
  debian: "Debian",
  ubuntu: "Ubuntu",
  fedora: "Fedora",
  android: "Android",
};

/** How good a kind of package is on a family. Missing means it does not work. */
const linuxExtra = { appimage: 70, flatpak: 60, tar: 50, zip: 45, binary: 40 };
const scores: Record<Family, Partial<Record<PackageKind, number>>> = {
  windows: {
    exe: 75,
    msi: 95,
    msix: 80,
    appx: 78,
    zip: 50,
    tar: 40,
    binary: 30,
  },
  debian: { deb: 100, ...linuxExtra },
  ubuntu: { deb: 100, snap: 65, ...linuxExtra },
  fedora: { rpm: 100, ...linuxExtra },
  android: { apk: 100, apks: 90, xapk: 88, apkm: 86, aab: 50 },
};

const kindWords: Record<PackageKind, string> = {
  exe: "A Windows program",
  msi: "A Windows installer package (msi)",
  msix: "An MSIX package",
  appx: "An AppX package",
  zip: "A zip archive",
  tar: "A tar archive",
  deb: "A Debian package",
  rpm: "An RPM package",
  appimage: "An AppImage",
  flatpak: "A Flatpak",
  snap: "A snap",
  apk: "An Android package",
  apks: "A set of Android packages",
  xapk: "An XAPK",
  apkm: "An APKM",
  aab: "An Android app bundle",
  binary: "A program",
  other: "A file",
};

/** Words for a list in a sentence. */
const shortWords: Partial<Record<PackageKind, string>> = {
  msi: "msi",
  msix: "MSIX",
  exe: "exe",
  zip: "zip",
  tar: "tar archive",
  appimage: "AppImage",
  deb: "deb",
  rpm: "rpm",
  flatpak: "Flatpak",
  snap: "snap",
  apk: "apk",
};

const word = (words: string) =>
  new RegExp(`(^|[^a-z0-9])(${words})($|[^a-z0-9])`);

/** Parts of a name that make a file a worse or better choice. */
const traits: [RegExp, number][] = [
  [word("portable"), -15],
  [word("debug|dev|nightly|canary|alpha|beta|preview"), -30],
  [word("musl"), -6],
  [
    word("cuda\\d*|cu\\d+|rocm|vulkan|opencl|sycl|openvino|hip|cann|metal"),
    -12,
  ],
  [word("cli|server|headless|daemon|agent|cmd|console"), -10],
  [word("legacy|win7|compat|baseline|compatibility|old"), -8],
  [word("unsigned|test|tests"), -20],
  [word("lite|minimal|nogui|no[-_]gui|slim"), -9],
  [word("noinstall"), -6],
  // Parts of an app and updates, not the app.
  [word("updater|frontend|reh|web"), -15],
  [/\.(nsis|msi)\.zip$|\.appimage\.tar\.gz$/, -5],
];

const distros: Record<string, RegExp> = {
  debian: /debian|bookworm|trixie|deb\d\d?/,
  ubuntu: /ubuntu|jammy|noble|plucky|questing|resolute/,
  fedora: /fedora|(^|[-_.])fc\d\d/,
  other:
    /(^|[-_.])el\d|centos|rhel|rocky|alma|opensuse|suse|leap|tumbleweed|(^|[-_.])arch|manjaro|alpine|amzn|amazon/,
};

const goodArch: Partial<Record<Arch, number>> = { x86_64: 8, universal: 4 };

function archScore(arch: Arch | null, family: Family): number | null {
  if (arch === null) return 2;
  // Windows runs 32 bit programs, the others need more for that.
  if (arch === "x86") return family === "windows" ? -20 : null;
  // Our phones translate 64 bit ARM, and nothing older.
  if (arch === "arm64" && family === "android") return -20;
  return goodArch[arch] ?? null;
}

const osOfFamily = (family: Family) =>
  family === "windows" || family === "android" ? family : "linux";

/** How well a file fits a system, or null when it can't go there. */
function scoreOf(
  { name, info }: Candidate,
  family: Family,
  appName: string,
): number | null {
  const base = scores[family][info.kind];
  if (base === undefined) return null;
  if (info.os !== null && info.os !== osOfFamily(family)) return null;
  // An archive or program without a system in its name is only a guess.
  const guess =
    info.os === null &&
    ["zip", "tar", "binary"].includes(info.kind) &&
    family !== "windows";
  if (
    guess &&
    family !== "debian" &&
    family !== "ubuntu" &&
    family !== "fedora"
  ) {
    return null;
  }
  const arch = archScore(info.arch, family);
  if (arch === null) return null;
  const lower = name.toLowerCase();
  let score = base + arch - (info.os === null ? 8 : 0);
  if (info.kind === "exe") {
    const installer =
      (info.installer !== null && info.installer !== "program") ||
      /setup|install|nsis/.test(lower);
    if (installer) score += 21;
  }
  for (const [pattern, change] of traits) {
    if (pattern.test(lower)) score += change;
  }
  if (family !== "windows" && family !== "android") {
    if (distros[family]?.test(lower)) score += 10;
    for (const [other, pattern] of Object.entries(distros)) {
      if (other !== family && pattern.test(lower)) score -= 25;
    }
  }
  if (family === "windows") {
    if (word("msvc").test(lower)) score += 2;
  }
  const app = appName.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (app && lower.replace(/[^a-z0-9]/g, "").startsWith(app)) score += 3;
  return score;
}

/**
 * An archive that names no system next to files that do is most likely the
 * source code, like app-1.0.tar.gz.
 */
function withoutSources(files: Candidate[]): Candidate[] {
  const named = files.some(({ info }) => info.os !== null);
  if (!named) return files;
  return files.filter(
    ({ info }) =>
      !["zip", "tar"].includes(info.kind) ||
      info.os !== null ||
      info.arch !== null,
  );
}

const byBest = (
  a: { score: number; file: Candidate },
  b: { score: number; file: Candidate },
) =>
  b.score - a.score ||
  a.file.name.length - b.file.name.length ||
  a.file.name.localeCompare(b.file.name);

const archWords: Partial<Record<Arch, string>> = {
  x86_64: " for 64 bit",
  x86: " for 32 bit",
  universal: " for every processor",
  // Only Android takes these.
  arm64: " for ARM, which our phones translate",
};

function explain(best: Candidate, others: Candidate[], family: Family): string {
  const { kind, arch, installer } = best.info;
  const setup = kind === "exe" && installer !== null && installer !== "program";
  const what = setup ? "A Windows installer" : (kindWords[kind] ?? "A file");
  const fits = `${what}${arch ? (archWords[arch] ?? "") : ""}`;
  if (others.length === 0) {
    return `${fits}, the only file that works on ${systemNames[family]}`;
  }
  const names = [
    ...new Set(
      others
        .map(({ info }) => info.kind)
        .filter((other) => other !== kind)
        .map((other) => shortWords[other] ?? other),
    ),
  ];
  return names.length > 0
    ? `${fits}, the best kind for ${systemNames[family]}. Also there: ${names.slice(0, 3).join(", ")}`
    : `${fits}, the closest of ${others.length + 1} like it`;
}

function whyNothing(files: Candidate[], family: Family): string {
  const os = osOfFamily(family);
  const usable = files.filter(
    ({ info }) => scores[family][info.kind] !== undefined,
  );
  const wrongArch = usable.filter(
    ({ info }) =>
      (info.os === null || info.os === os) &&
      archScore(info.arch, family) === null,
  );
  const base = `No file here works on ${systemNames[family]}`;
  if (wrongArch.length === 0) return base;
  return `${base}. What fits is built for another processor`;
}

export interface MatchOptions {
  /** The name of the app or repo, to prefer its main file. */
  appName: string;
  /** Name patterns people chose earlier, by system. */
  rules: Record<string, string>;
  /** Files a person chose for this build, by system. */
  chosen?: Record<string, string>;
}

/** One pick for every system asked for. */
export function match(
  files: Candidate[],
  systems: string[],
  { appName, rules, chosen = {} }: MatchOptions,
): Pick[] {
  return systems.map((system): Pick => {
    const family = familyOf(system);
    const nothing = (why: string) => ({
      system,
      file: null,
      why,
      chosen: false,
    });
    if (!family) return nothing("Nobody knows what runs on this system");
    const picked = files.find(({ id }) => id === chosen[system]);
    if (picked) {
      return {
        system,
        file: picked.id,
        why: "You picked this file",
        chosen: true,
      };
    }
    const fitting = withoutSources(files)
      .flatMap((file) => {
        const score = scoreOf(file, family, appName);
        return score === null ? [] : [{ file, score }];
      })
      .sort(byBest);
    const rule = rules[system];
    const ruled = rule
      ? files
          .filter(({ name }) => fitsPattern(name, rule))
          .sort((a, b) => a.name.localeCompare(b.name))[0]
      : undefined;
    if (ruled) {
      return {
        system,
        file: ruled.id,
        why: "It matches the file you picked for an earlier build",
        chosen: false,
      };
    }
    const [best, ...rest] = fitting;
    if (!best) return nothing(whyNothing(files, family));
    return {
      system,
      file: best.file.id,
      why: explain(
        best.file,
        rest.map(({ file }) => file),
        family,
      ),
      chosen: false,
    };
  });
}
