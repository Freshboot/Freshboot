/**
 * Makes an example for a shape of the API description, so every route shows
 * what to send and what comes back. A route says its own where the shape alone
 * can't know it, and a test checks every one against the shape.
 */
import type { z } from "zod";

type Shape = z.core.JSONSchema.BaseSchema;
type Shapes = Record<string, Shape>;

const WHEN = "2026-01-15T09:30:00.000Z";

/** Values that read like the real ones, by the name of the property. */
const words: Record<string, string> = {
  app: "p_2Lm7QwRt9xKc4VbN",
  arch: "amd64",
  artifact: "a_9TgH3mPz6vQs1LdE",
  build: "b_5NcX8rWy2jFk7HaU",
  command: "uname -a",
  computer: "build-server",
  email: "ada@example.com",
  emailDomain: "example.com",
  host: "builtin",
  id: "t_4kQ9sVbJ1pZm6XeA",
  link: "https://example.com/releases/hello_1.4.0_amd64.deb",
  locale: "en-US",
  machine: "m_8JcVQxA7rWp3nKdT",
  message: "It worked",
  name: "Release check",
  ok: "true",
  password: "correct horse battery",
  path: "/home/user/Downloads/report.txt",
  secondStep: "123456",
  server: "https://freshboot.example.com",
  "server.publicUrl": "https://freshboot.example.com",
  system: "debian-13",
  text: "Hello",
  timeZone: "America/Chicago",
  url: "https://example.com",
  username: "ada",
  version: "1.4.0",
};

/** For the patterns that no name gives away. */
const others = [
  "debian-13",
  "a".repeat(43),
  "a".repeat(86),
  "XXXXX-XXXXX-XXXXX-XXXXX-XXXXX",
];

function text(name: string, shape: Shape): string {
  if (shape.format === "date-time") return WHEN;
  if (shape.format === "uri") return words.url ?? "";
  if (shape.format === "email") return words.email ?? "";
  if (/sha256|hash|fingerprint/i.test(name)) return "3f7a".repeat(16);
  if (/At$/.test(name)) return WHEN;
  if (/Id$/.test(name)) return words[name.slice(0, -2)] ?? words.id ?? "";
  const known = words[name] ?? name;
  const most = shape.maxLength ?? known.length;
  const value = known.slice(0, most).padEnd(shape.minLength ?? 0, "x");
  if (!shape.pattern) return value;
  const pattern = new RegExp(shape.pattern, "u");
  return [value, ...others].find((one) => pattern.test(one)) ?? value;
}

/** An example of `shape`. `shapes` are the ones with a name. */
export function exampleOf(
  shape: Shape,
  shapes: Shapes,
  name = "",
  depth = 0,
): unknown {
  if (shape.$ref) {
    const ref = shape.$ref.split("/").at(-1) ?? "";
    return exampleOf(shapes[ref] ?? {}, shapes, name, depth);
  }
  if (shape.const !== undefined) return shape.const;
  if (shape.enum) return shape.enum[0];
  const options = shape.anyOf ?? shape.oneOf;
  if (options) {
    const some = options.find((one) => (one as Shape).type !== "null");
    return exampleOf((some ?? {}) as Shape, shapes, name, depth);
  }
  if (shape.allOf) {
    return Object.assign(
      {},
      ...shape.allOf.map((one) => exampleOf(one as Shape, shapes, name, depth)),
    );
  }
  const next = (inner: unknown, as: string) =>
    exampleOf(inner as Shape, shapes, as, depth + 1);
  const type = Array.isArray(shape.type)
    ? shape.type.find((one) => one !== "null")
    : shape.type;
  switch (type) {
    case "object": {
      const required = new Set(shape.required);
      const all = Object.entries(shape.properties ?? {});
      // Deep inside, only what has to be there.
      const some = depth > 3 ? all.filter(([key]) => required.has(key)) : all;
      return Object.fromEntries(
        some.map(([key, value]) => [key, next(value, key)]),
      );
    }
    case "array": {
      const one = next(shape.items ?? {}, name.replace(/s$/, ""));
      return Array.from(
        { length: Math.max(1, shape.minItems ?? 0) },
        () => one,
      );
    }
    case "string":
      return text(name, shape);
    case "integer":
    case "number": {
      const least = shape.minimum ?? shape.exclusiveMinimum;
      const value = typeof least === "number" && least > 1 ? least : 1;
      return Math.min(value, shape.maximum ?? value);
    }
    case "boolean":
      return shape.default ?? false;
    case "null":
      return null;
    // A shape the description can't say, so only the name is known.
    default:
      return words[name] ?? {};
  }
}
