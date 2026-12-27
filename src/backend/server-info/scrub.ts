/** Takes out what must not be in a file that people post in public. */

/** The last part of a name with dots that is a file and no address. */
const FILES = new Set(
  "ts tsx js mjs cjs json go sql db log css html map exe msi deb rpm apk appimage zip gz xz iso qcow2 sock conf yaml yml sh ps1 dll so txt md".split(
    " ",
  ),
);

const rules: [RegExp, string | ((found: string) => string)][] = [
  [/-----BEGIN [\s\S]*?(-----END [^-]*-----|$)/g, "[key]"],
  // Where an error comes from in our own files is safe, and what helps most.
  [/file:\/\/\/[^\s"'<>()]*?\/(src|node_modules)\//g, "$1/"],
  // The user, the path and the query of an address can all hold secrets.
  [/\b([a-z][a-z0-9+.-]{1,20}):\/\/[^\s"'<>()]+/gi, "[address]"],
  [/\b(bearer|basic)\s+[^\s"',;]+/gi, "[token]"],
  [
    /(["']?[\w-]*(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|private[_-]?key)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
    "$1[removed]",
  ],
  [/[^\s"'<>@=:]+@[^\s"'<>@]+/g, "[email]"],
  [/\b\d{1,3}(\.\d{1,3}){3}\b/g, "[address]"],
  [/(?<![\w:])(?:[0-9a-f]{0,4}:){3,7}[0-9a-f]{0,4}(?![\w:])/gi, "[address]"],
  [/(?<![\w:])[0-9a-f]{0,4}::[0-9a-f:]{1,30}(?![\w:])/gi, "[address]"],
  [/\b[0-9a-f]{2}([:-][0-9a-f]{2}){5}\b/gi, "[address]"],
  [/((?:\/home|\/Users|C:\\Users)[/\\])[^/\\\s"':]+/gi, "$1[name]"],
  // Tokens: long, and a word of a program has no digits in it.
  [
    /[A-Za-z0-9_+/=.-]{20,}/g,
    (found) =>
      found.replace(/[A-Za-z0-9_+=-]{20,}/g, (part) =>
        /\d/.test(part) || part.length >= 32 ? "[token]" : part,
      ),
  ],
  [
    // Not a function in a stack trace, like Tests.create (src/x.ts:1:2).
    /\b(?![\w.]+ \((?:(?:src|node_modules)\/|node:))(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z][a-z0-9-]*)\b/gi,
    (found) => {
      const last = found.split(".").at(-1)?.toLowerCase() ?? "";
      return FILES.has(last) ? found : "[address]";
    },
  ],
];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `names` is what people and their things are called on this server. */
export function scrubber(names: string[]): (text: string) => string {
  const known = [...new Set(names.map((name) => name.trim()))]
    .filter((name) => name.length > 1)
    // The longest first, so no half of a name is left.
    .sort((a, b) => b.length - a.length);
  const all =
    known.length > 0
      ? new RegExp(
          `(?<![\\p{L}\\p{N}])(?:${known.map(escape).join("|")})(?![\\p{L}\\p{N}])`,
          "giu",
        )
      : null;
  return (text) => {
    let clean = all ? text.replace(all, "[name]") : text;
    for (const [pattern, by] of rules) {
      clean =
        typeof by === "string"
          ? clean.replace(pattern, by)
          : clean.replace(pattern, by);
    }
    return clean;
  };
}
