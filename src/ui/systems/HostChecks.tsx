import { useTranslation } from "react-i18next";
import { DocsLink } from "@/components/docs-link";
import { StatusDot } from "@/components/status";
import type { Host } from "@/types/api";

const TONES = {
  error: "bad",
  warning: "warn",
  unknown: "idle",
  ok: "ok",
} as const;

/** What decides how well machines run. */
const BASICS = new Set(["kvm", "processor", "nested", "memory", "disk-space"]);

/**
 * What a host found about its computer, the worst first. Each message already
 * says what to do. `basics` also shows the main ones when they are fine.
 */
export function HostChecks({
  facts,
  basics = false,
}: {
  facts: NonNullable<Host["facts"]>;
  basics?: boolean;
}) {
  const { t } = useTranslation();
  const statuses = ["error", "warning", "unknown", "ok"] as const;
  const checks = statuses.flatMap((status) =>
    facts.checks
      .filter((check) => check.status === status)
      .filter(({ id }) => status !== "ok" || (basics && BASICS.has(id)))
      .map((check) => ({ ...check, status })),
  );
  if (!checks.length) return null;
  const isVirtual = facts.checks.some(
    ({ id, status }) => id === "nested" && status === "warning",
  );
  return (
    <ul className="flex w-full flex-col gap-1">
      {checks.map(({ id, status, message }) => (
        <li key={id} className="flex items-baseline gap-2">
          <StatusDot tone={TONES[status]} title={t(`hosts.check.${status}`)} />
          <div className="min-w-0">
            <p>{message}</p>
            {id === "kvm" && status === "error" && (
              <p className="text-small text-fg-dim">
                {t(isVirtual ? "hosts.kvmVirtual" : "hosts.kvmReal")}{" "}
                <DocsLink core="kvm">{t("hosts.kvmDocs")}</DocsLink>
              </p>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
