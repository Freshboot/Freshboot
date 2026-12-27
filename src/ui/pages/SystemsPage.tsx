import { useTranslation } from "react-i18next";
import { DocsLink } from "@/components/docs-link";
import { EmptyState } from "@/components/empty-state";
import { DeviceDesktopIcon } from "@/components/icons";
import { SectionCard } from "@/components/section-card";
import { StatusBadge, StatusDot, type StatusTone } from "@/components/status";
import { SystemIcon } from "@/components/system-icon";
import { Table } from "@/components/table";
import { live } from "@/data/live";
import { readiness, type Readiness } from "@/lib/systems";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import type { Host } from "@/types/api";

const TONES: Record<Readiness, StatusTone> = {
  ready: "ok",
  building: "info",
  failed: "bad",
  not_built: "idle",
  no_host: "warn",
};

const CHECK_TONES = { error: "bad", warning: "warn", unknown: "idle" } as const;

/** What a host found wrong with its computer, the worst first. */
function HostProblems({ facts }: { facts: NonNullable<Host["facts"]> }) {
  const { t } = useTranslation();
  const problems = (["error", "warning", "unknown"] as const).flatMap(
    (status) =>
      facts.checks
        .filter((check) => check.status === status)
        .map((check) => ({ ...check, status })),
  );
  if (!problems.length) return null;
  const isVirtual = facts.checks.some(
    ({ id, status }) => id === "nested" && status === "warning",
  );
  return (
    <ul className="flex w-full flex-col gap-1">
      {problems.map(({ id, status, message }) => (
        <li key={id} className="flex items-baseline gap-2">
          <StatusDot
            tone={CHECK_TONES[status]}
            title={t(`hosts.check.${status}`)}
          />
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

function HostRow({ host }: { host: Host }) {
  const { t } = useTranslation();
  const { facts } = host;
  const details = facts && [
    t("hosts.cores", { count: facts.cpu.cores }),
    t("hosts.memory", { gb: Math.round(facts.memoryMb / 1024) }),
    t("hosts.systems", { count: host.systems.length }),
    ...(facts.fake ? [t("hosts.fake")] : []),
  ];
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h3 className="font-strong">{host.name}</h3>
      <p>{t(`hosts.state.${host.state}`)}</p>
      {details && (
        <p className="w-full text-small text-fg-dim">{details.join(" | ")}</p>
      )}
      {facts && <HostProblems facts={facts} />}
    </li>
  );
}

export function SystemsPage() {
  const { t } = useTranslation();
  const systems = live.use((state) => state.systems);
  const hosts = live.use((state) => state.hosts);
  const error = live.use((state) => state.error);
  return (
    <Page crumbs={[{ label: t("nav.systems"), icon: <DeviceDesktopIcon /> }]}>
      {!systems ? (
        <Waiting error={error} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <SectionCard title={t("nav.systems")} className="shrink-0">
            {systems.length === 0 ? (
              <EmptyState
                title={t("systems.empty")}
                hint={t("systems.emptyHint")}
              />
            ) : (
              <Table
                label={t("nav.systems")}
                rows={systems}
                rowKey={(system) => system.id}
                columns={[
                  {
                    id: "name",
                    header: t("systems.name"),
                    cell: (system) => (
                      <span className="flex items-center gap-2">
                        <SystemIcon system={system} />
                        <span className="truncate">{system.name}</span>
                      </span>
                    ),
                    sortValue: (system) => system.name,
                    fill: true,
                    minWidth: 180,
                  },
                  {
                    id: "state",
                    header: t("systems.state.title"),
                    cell: (system) => {
                      const state = readiness(system);
                      return (
                        <StatusBadge tone={TONES[state]}>
                          {t(`systems.state.${state}`)}
                        </StatusBadge>
                      );
                    },
                    sortValue: readiness,
                    width: 150,
                  },
                ]}
              />
            )}
          </SectionCard>
          {hosts && (
            <SectionCard title={t("hosts.title")} className="shrink-0">
              <ul className="flex flex-col gap-3">
                {hosts.map((host) => (
                  <HostRow key={host.id} host={host} />
                ))}
              </ul>
            </SectionCard>
          )}
        </div>
      )}
    </Page>
  );
}
