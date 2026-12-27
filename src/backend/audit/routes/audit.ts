import { once } from "node:events";
import {
  AuditCheck,
  AuditEntry,
  AuditExport,
  AuditQuery,
} from "../../../types/audit.ts";
import { pageOf } from "../../../types/api.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

const columns = [
  "id",
  "time",
  "username",
  "userId",
  "via",
  "action",
  "targetType",
  "targetId",
  "targetName",
  "ok",
  "address",
  "details",
  "hash",
] as const;

/** One value for a CSV file, that a spreadsheet can't take for a formula. */
function cell(value: unknown): string {
  const text = value === null ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function csvLine({ target, details, ...entry }: AuditEntry & { hash: string }) {
  const values = {
    ...entry,
    targetType: target?.type ?? null,
    targetId: target?.id ?? null,
    targetName: target?.name ?? null,
    details: JSON.stringify(details),
  };
  return columns.map((column) => cell(values[column])).join(",");
}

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
      path: "/api/v1/audit/export",
      tag: "Audit log",
      summary: "Everything that fits the filter as a file, oldest first",
      description:
        "As CSV, or as JSON lines with one entry on each line. Each entry has its hash.",
      query: AuditExport,
      raw: "text/plain",
      handle: async ({ query, caller, client, res }) => {
        const { format, ...filter } = query;
        audit.write(
          { caller, client },
          { action: "audit.exported", details: query },
        );
        const csv = format === "csv";
        res.set({
          "Content-Type": `${csv ? "text/csv" : "application/jsonl"}; charset=utf-8`,
          "Content-Disposition": `attachment; filename="freshboot-audit.${format}"`,
        });
        if (csv) res.write(`${columns.join(",")}\r\n`);
        for (const entries of audit.export(filter)) {
          const text = entries
            .map((entry) =>
              csv ? `${csvLine(entry)}\r\n` : `${JSON.stringify(entry)}\n`,
            )
            .join("");
          // "close" comes when nobody reads it any more.
          if (!res.write(text)) {
            await Promise.race([once(res, "drain"), once(res, "close")]);
          }
          if (res.closed) return;
        }
        res.end();
      },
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
