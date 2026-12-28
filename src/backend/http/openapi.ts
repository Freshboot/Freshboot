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
import { ruleFor, type Rules } from "./authz.ts";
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

function parameters(
  type: z.ZodObject | undefined,
  place: "path" | "query" | "header",
) {
  if (!type) return [];
  const { properties = {}, required = [] } = describer().schema(type, "input");
  return Object.entries(properties).map(([name, value]) => ({
    name,
    in: place,
    required: required.includes(name),
    schema: value,
  }));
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
    const content = route.raw
      ? { [route.raw]: { schema: { type: "string" } } }
      : route.response && {
          "application/json": { schema: schema(route.response, "output") },
        };
    paths[path] ??= {};
    paths[path][route.method.toLowerCase()] = {
      operationId: operationId(route),
      tags: [route.tag],
      summary: route.summary,
      description: [
        route.description,
        access[rule.access],
        rule.session && "Needs a session, an API key can't do this.",
        rule.note,
      ]
        .filter(Boolean)
        .join("\n\n"),
      security:
        rule.access === "public"
          ? []
          : rule.access === "guest"
            ? [{ guest: [] }]
            : [...(rule.session ? [] : [{ token: [] }]), { session: [] }],
      parameters: [
        ...parameters(route.params, "path"),
        ...parameters(route.query, "query"),
        ...parameters(route.headers, "header"),
      ],
      ...(route.body && {
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: schema(route.body, "input") },
          },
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
        default: { $ref: "#/components/responses/Error" },
      },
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
          name: "freshboot_guest_<id of the link>",
          description:
            "The cookie a browser gets when it opens a shared link. It counts for that link only. With HTTPS its name starts with __Host-.",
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
