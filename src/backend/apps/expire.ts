/** Removes the builds of pull requests that went quiet. */
import type { AuditLog } from "../audit/audit.ts";
import { log } from "../log.ts";
import type { Settings } from "../settings/settings.ts";
import type { Apps } from "./apps.ts";

export function expireBuilds(
  {
    apps,
    settings,
    audit,
  }: {
    apps: Apps;
    settings: Settings;
    audit: AuditLog;
  },
  now = Date.now(),
): void {
  const days = settings.get("apps.pullRequestDays");
  for (const { app, build } of apps.expire(days, now)) {
    log.info("removed a build of a quiet pull request", { build: build.id });
    audit.write(
      { caller: { kind: "command" }, client: null },
      {
        action: "build.deleted",
        target: { type: "app", id: app.id, name: app.name },
        details: { build: build.id, number: build.number, reason: "age" },
      },
    );
  }
}
