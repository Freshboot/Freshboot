import { AuditCheck, AuditEntry, AuditQuery } from "../../../types/audit.ts";
import { pageOf } from "../../../types/api.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

export function auditRoutes({ audit }: Services): Route[] {
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/audit",
      tag: "Audit log",
      summary: "Who did what, newest first",
      query: AuditQuery,
      response: pageOf(AuditEntry),
      handle: ({ query }) => audit.list(query),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/audit/check",
      tag: "Audit log",
      summary: "Checks that nobody changed the audit log",
      description:
        "Every entry has a hash over itself and the one before. Keep the head somewhere else to notice a log that was replaced as a whole.",
      response: AuditCheck,
      handle: () => audit.check(),
    }),
  ];
}
