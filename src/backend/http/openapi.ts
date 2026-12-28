import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { User } from "../../types/accounts.ts";
import { ApiError, Host } from "../../types/api.ts";
import { AuditEntry } from "../../types/audit.ts";
import { MachineState } from "../../types/machines.ts";
import { Share, SharedFile, SharedMachine } from "../../types/share.ts";
import { System } from "../../types/systems.ts";
import {
  KeptFile,
  Machine,
  Operation,
  SystemOffer,
  Test,
  TestSetup,
  TimelineEntry,
  Upload,
} from "../../types/tests.ts";
import { version } from "../config.ts";
import { ruleFor, type Rule, type Rules } from "./authz.ts";
import { exampleOf } from "./examples.ts";
import type { Route } from "./route.ts";

/** Shapes with a name of their own, so they are in the file only once. */
const names = z.registry<{ id: string }>();
for (const [id, type] of Object.entries({
  AuditEntry,
  Host,
  KeptFile,
  Machine,
  MachineState,
  Operation,
  Share,
  SharedFile,
  SharedMachine,
  System,
  SystemOffer,
  Test,
  TestSetup,
  TimelineEntry,
  Upload,
  User,
})) {
  names.add(type, { id });
}

type Shape = z.core.JSONSchema.BaseSchema;

/** Collects the shapes with a name while it describes others. */
function describer() {
  const schemas: Record<string, Shape> = {};
  const schema = (type: z.ZodType, io: "input" | "output"): Shape => {
    // Inside of something even the type itself becomes a reference.
    const whole = z.toJSONSchema(z.object({ type }), {
      io,
      unrepresentable: "any",
      metadata: names,
    });
    const { $defs = {}, properties } = JSON.parse(
      JSON.stringify(whole).replaceAll('"#/$defs/', '"#/components/schemas/'),
    ) as { $defs?: Record<string, Shape>; properties: { type: Shape } };
    for (const [name, { id: _, ...shape }] of Object.entries($defs)) {
      const known = schemas[name];
      if (known && !isDeepStrictEqual(known, shape)) {
        throw new Error(`${name} is not the same everywhere in the API`);
      }
      schemas[name] = shape;
    }
    return properties.type;
  };
  return { schema, schemas };
}

const access = {
  public: "Anyone can call this.",
  host: "Only for connected hosts.",
  guest: "Only for a browser that opened this shared link.",
  viewer: "Needs an account.",
  member: "Needs the role member or admin.",
  admin: "Needs the role admin.",
};

/** What an id looks like, by the part of the path before it. */
const ids: Record<string, string> = {
  apps: "p_2Lm7QwRt9xKc4VbN",
  artifacts: "a_9TgH3mPz6vQs1LdE",
  builds: "b_5NcX8rWy2jFk7HaU",
  hosts: "builtin",
  invites: "i_3Vd8KpLq2sRm6TzY",
  keys: "k_7HsB2nWx9cFj4QpM",
  machines: "m_8JcVQxA7rWp3nKdT",
  operations: "s_6PfK1yRz8tGh3VwB",
  sessions: "se_4Rm9XkQ2vLp7NcD",
  systems: "debian-13",
  tests: "t_4kQ9sVbJ1pZm6XeA",
  users: "u_1WqZ5tHj8bNs3FdG",
};

/** The segment before `:name` in the path says what the id is of. */
function idFor(path: string, name: string): string | undefined {
  const parts = path.split("/");
  return ids[parts[parts.indexOf(`:${name}`) - 1] ?? ""];
}

interface Parameter {
  name: string;
  in: "path" | "query" | "header";
  required: boolean;
  schema: Shape;
  example: unknown;
}

function parameters(
  route: Route,
  type: z.ZodObject | undefined,
  place: Parameter["in"],
): Parameter[] {
  if (!type) return [];
  const { schema, schemas } = describer();
  const { properties = {}, required = [] } = schema(type, "input");
  const own =
    route.example?.[
      place === "path" ? "params" : place === "query" ? "query" : "headers"
    ];
  return Object.entries(properties).map(([name, value]) => ({
    name,
    in: place,
    required: required.includes(name),
    schema: value as Shape,
    example:
      own?.[name] ??
      (place === "path" ? idFor(route.path, name) : undefined) ??
      exampleOf(value as Shape, schemas, name),
  }));
}

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The same call with curl. */
function curl(
  route: Route,
  rule: Rule,
  given: Parameter[],
  body: unknown,
): string {
  const path = route.path.replace(/:(\w+)/g, (_, name: string) =>
    String(given.find((one) => one.name === name)?.example),
  );
  const query = given
    .filter((one) => one.in === "query" && one.required)
    .map(
      ({ name, example }) => `${name}=${encodeURIComponent(String(example))}`,
    )
    .join("&");
  const words = [`curl "$FRESHBOOT_URL${path}${query && `?${query}`}"`];
  if (route.method !== "GET") words[0] += ` -X ${route.method}`;
  if (rule.session || rule.access === "guest") {
    words.push("-b cookies.txt");
  } else if (rule.access !== "public" && rule.access !== "host") {
    words.push('-H "Authorization: Bearer $FRESHBOOT_TOKEN"');
  }
  if (body !== undefined) {
    words.push('-H "Content-Type: application/json"');
    words.push(`-d ${quoted(JSON.stringify(body))}`);
  }
  if (route.rawBody) {
    words.push(`-H "Content-Type: ${route.rawBody}"`, "--data-binary @file");
  }
  if (route.raw) words.push("-o file");
  return words.join(" \\\n  ");
}

/** "GET /api/v1/hosts/:id" becomes getHostsId, a name code generators like. */
function operationId({ method, path }: Route) {
  const words = path.replace("/api/v1", "").match(/[A-Za-z0-9]+/g) ?? [];
  return (
    method.toLowerCase() +
    words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("")
  );
}

/** Makes the OpenAPI description of these routes. */
export function describeApi(routes: Route[], rules: Rules) {
  const { schema, schemas } = describer();
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const rule = ruleFor(rules, route);
    const path = route.path.replace(/:(\w+)/g, "{$1}");
    const media = (type: z.ZodType, io: "input" | "output", own: unknown) => {
      const shape = schema(type, io);
      return {
        schema: shape,
        example: own ?? exampleOf(shape, schemas),
      };
    };
    const content = route.raw
      ? { [route.raw]: { schema: { type: "string" } } }
      : route.response && {
          "application/json": media(
            route.response,
            "output",
            route.example?.response,
          ),
        };
    const sent = route.body && media(route.body, "input", route.example?.body);
    const given = [
      ...parameters(route, route.params, "path"),
      ...parameters(route, route.query, "query"),
      ...parameters(route, route.headers, "header"),
    ];
    paths[path] ??= {};
    paths[path][route.method.toLowerCase()] = {
      operationId: operationId(route),
      tags: [route.tag],
      summary: route.summary,
      description: [
        route.description ?? `${route.summary}.`,
        access[rule.access],
        rule.session && "Needs a session, an API key can't do this.",
        rule.note && `${rule.note.replace(/\.$/, "")}.`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      security:
        rule.access === "public"
          ? []
          : rule.access === "guest"
            ? [{ guest: [] }]
            : [...(rule.session ? [] : [{ token: [] }]), { session: [] }],
      parameters: given,
      ...(sent && {
        requestBody: {
          required: true,
          content: { "application/json": sent },
        },
      }),
      ...(route.rawBody && {
        requestBody: {
          required: true,
          content: {
            [route.rawBody]: { schema: { type: "string", format: "binary" } },
          },
        },
      }),
      responses: {
        [content ? "200" : "204"]: {
          description: content ? "It worked" : "It worked, there is no content",
          ...(content && { content }),
        },
        "4XX": { $ref: "#/components/responses/Error" },
        default: { $ref: "#/components/responses/Error" },
      },
      "x-codeSamples": [
        { lang: "Shell", source: curl(route, rule, given, sent?.example) },
      ],
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Freshboot",
      version,
      description:
        "Lists answer with items and next. Pass next as cursor to get the page after it. Every error has the same shape: a code for programs and a message for people.",
      license: { name: "Apache 2.0", identifier: "Apache-2.0" },
    },
    // The address is wherever you run it.
    servers: [{ url: "/", description: "Your Freshboot server" }],
    paths,
    components: {
      schemas,
      securitySchemes: {
        token: {
          type: "http",
          scheme: "bearer",
          description: "An API key. Make one in the settings of your account.",
        },
        session: {
          type: "apiKey",
          in: "cookie",
          name: "freshboot_session",
          description:
            "The cookie a browser gets when somebody signs in. With HTTPS its name starts with __Host-.",
        },
        guest: {
          type: "apiKey",
          in: "cookie",
          name: "freshboot_guest_LINK",
          description:
            "The cookie a browser gets when it opens a shared link. It counts for that link only, and LINK is the id of the link. With HTTPS its name starts with __Host-.",
        },
      },
      responses: {
        Error: {
          description: "It did not work",
          content: {
            "application/json": { schema: schema(ApiError, "output") },
          },
        },
      },
    },
  };
}
