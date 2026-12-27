import { z } from "zod";
import { ApiError } from "../../types/api.ts";
import { version } from "../config.ts";
import { ruleFor, type Rules } from "./authz.ts";
import type { Route } from "./route.ts";

const schema = (type: z.ZodType, io: "input" | "output") => {
  const { $schema: _, ...rest } = z.toJSONSchema(type, {
    io,
    unrepresentable: "any",
  });
  return rest;
};

const access = {
  public: "Anyone can call this.",
  host: "Only for connected hosts.",
  viewer: "Needs an account.",
  member: "Needs the role member or admin.",
  admin: "Needs the role admin.",
};

function parameters(type: z.ZodObject | undefined, place: "path" | "query") {
  if (!type) return [];
  const { properties = {}, required = [] } = schema(type, "input");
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
          : [...(rule.session ? [] : [{ token: [] }]), { session: [] }],
      parameters: [
        ...parameters(route.params, "path"),
        ...parameters(route.query, "query"),
      ],
      ...(route.body && {
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: schema(route.body, "input") },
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
