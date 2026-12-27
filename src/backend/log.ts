type Fields = Record<string, unknown>;

interface Line {
  at: string;
  level: "info" | "warn" | "error";
  text: string;
}

const KEPT = 100;
/** The last warnings and errors, for the diagnostics file. */
const problems: Line[] = [];
export const recentProblems = (): readonly Line[] => problems;

function write(level: Line["level"], text: string, fields: Fields) {
  const rest = Object.entries(fields)
    .map(([name, value]) => {
      if (value instanceof Error) return `${name}=${value.stack}`;
      return `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`;
    })
    .join(" ");
  // Text from outside could hold line breaks or terminal codes.
  const safe = `${text} ${rest}`
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f]/g, " ")
    .trimEnd();
  const at = new Date().toISOString();
  if (level !== "info") {
    problems.push({ at, level, text: safe.slice(0, 2000) });
    if (problems.length > KEPT) problems.shift();
  }
  console[level](`${at} ${level} ${safe}`);
}

export const log = {
  info: (text: string, fields: Fields = {}) => write("info", text, fields),
  warn: (text: string, fields: Fields = {}) => write("warn", text, fields),
  error: (text: string, fields: Fields = {}) => write("error", text, fields),
};
