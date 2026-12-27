type Fields = Record<string, unknown>;

function write(level: "info" | "warn" | "error", text: string, fields: Fields) {
  const rest = Object.entries(fields)
    .map(([name, value]) => {
      if (value instanceof Error) return `${name}=${value.stack}`;
      return `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`;
    })
    .join(" ");
  // Text from outside could hold line breaks or terminal codes.
  // eslint-disable-next-line no-control-regex
  const safe = `${text} ${rest}`.replace(/[\u0000-\u0009\u000b-\u001f]/g, " ");
  console[level](`${new Date().toISOString()} ${level} ${safe.trimEnd()}`);
}

export const log = {
  info: (text: string, fields: Fields = {}) => write("info", text, fields),
  warn: (text: string, fields: Fields = {}) => write("warn", text, fields),
  error: (text: string, fields: Fields = {}) => write("error", text, fields),
};
