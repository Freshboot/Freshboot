import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine } from "@/components/form-row";
import { DeviceDesktopIcon } from "@/components/icons";
import { SectionCard, SectionColumns } from "@/components/section-card";
import { SystemIcon } from "@/components/system-icon";
import { live } from "@/data/live";
import { useCan } from "@/data/session";
import { errorText } from "@/lib/errors";
import { formatSize } from "@/lib/format";
import { navigate } from "@/lib/router";
import { daysLeft, type SystemHost } from "@/lib/systems";
import { date } from "@/lib/time";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import type { SystemOffer } from "@/types/tests";
import { cancelBuild, systemPath } from "./api";
import { BuildDialog } from "./BuildDialog";
import { BuildLog } from "./BuildLog";
import { BuildScreen } from "./BuildScreen";
import { BuildSteps } from "./BuildSteps";
import { openMachine } from "./open-machine";

/** One system on one host: how its build goes, or what it is now. */
function HostBuild({
  system,
  host,
  onBuild,
}: {
  system: SystemOffer;
  host: SystemHost;
  onBuild: () => void;
}) {
  const { t } = useTranslation();
  const admin = useCan("admin");
  const member = useCan("member");
  const [opening, setOpening] = useState(false);
  const { build, error } = host;
  const ready = host.state === "ready";

  const cancel = () =>
    void cancelBuild(host.id, system.id).catch((problem: unknown) =>
      toast.error(errorText(t, problem)),
    );
  const open = async () => {
    setOpening(true);
    await openMachine(t, system);
    setOpening(false);
  };

  return (
    <SectionCard
      title={host.name}
      className="shrink-0"
      actions={
        admin &&
        host.connected &&
        (build ? (
          <Button onClick={cancel}>{t("build.cancel")}</Button>
        ) : (
          <Button onClick={onBuild}>
            {t(error ? "build.again" : ready ? "build.rebuild" : "build.start")}
          </Button>
        ))
      }
    >
      {!host.connected && <p>{t("build.hostAway")}</p>}
      {build ? (
        <>
          {/* Side by side on a wide screen, so the log stays in sight. */}
          <SectionColumns
            side={
              admin &&
              build.screen && (
                <BuildScreen
                  key={`${build.startedAt}:${build.number}`}
                  host={host.id}
                  system={system.id}
                  name={system.name}
                />
              )
            }
          >
            <BuildSteps build={build} />
          </SectionColumns>
          <p className="text-small text-fg-dim">{t("build.leave")}</p>
        </>
      ) : (
        <>
          {error && (
            <div className="flex flex-col gap-1">
              <ErrorLine>
                {t("build.failed", { reason: error.message })}
              </ErrorLine>
              {ready && <p>{t("build.oldKept")}</p>}
            </div>
          )}
          {ready ? (
            <div className="flex flex-col items-start gap-2">
              <p>
                {[
                  t("build.ready"),
                  ...(host.builtAt
                    ? [t("build.builtAt", { date: date(host.builtAt) })]
                    : []),
                  ...(host.diskMb
                    ? [
                        t("build.onDisk", {
                          size: formatSize(host.diskMb * 1024 * 1024),
                        }),
                      ]
                    : []),
                ].join(" | ")}
              </p>
              {host.source && (
                <p className="text-small text-fg-dim">
                  {[
                    t(`source.kind.${host.source.kind}`),
                    host.source.name,
                    ...(host.source.edition ? [host.source.edition] : []),
                  ].join(" | ")}
                </p>
              )}
              {host.source?.why && (
                <p className="text-small text-fg-dim">{host.source.why}</p>
              )}
              {host.expiresAt && (
                <p className="text-warn">
                  {t("build.evaluation", { count: daysLeft(host.expiresAt) })}
                </p>
              )}
              {member && host.connected && host.enabled && (
                <Button
                  variant="primary"
                  busy={opening}
                  onClick={() => void open()}
                >
                  {t("build.open")}
                </Button>
              )}
            </div>
          ) : (
            !error && <p className="text-fg-dim">{t("build.notBuilt")}</p>
          )}
        </>
      )}
      {admin && host.connected && (
        <BuildLog
          key={build?.startedAt ?? "last"}
          host={host.id}
          system={system.id}
          running={!!build}
        />
      )}
    </SectionCard>
  );
}

/** Where a build is watched, and where a system is once it is built. */
export function SystemPage({ id }: { id: string }) {
  const { t } = useTranslation();
  const systems = live.use((state) => state.systems);
  const loadError = live.use((state) => state.error);
  const [building, setBuilding] = useState<string | null>(null);
  const system = systems?.find((one) => one.id === id);
  const others = (systems ?? []).filter(
    (one) => one.id !== id && one.hosts.some((host) => host.build),
  );
  return (
    <Page
      docs={system?.family}
      crumbs={[
        {
          label: t("nav.systems"),
          path: "/systems",
          icon: <DeviceDesktopIcon />,
        },
        {
          label: system?.name ?? id,
          icon: system && <SystemIcon system={system} />,
        },
      ]}
    >
      {!systems ? (
        <Waiting error={loadError} />
      ) : !system ? (
        <EmptyState title={t("build.missing")} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          {system.note && (
            <p className="max-w-form-width text-fg-dim">{system.note}</p>
          )}
          {system.hosts.map((host) => (
            <HostBuild
              key={host.id}
              system={system}
              host={host}
              onBuild={() => setBuilding(host.id)}
            />
          ))}
          {others.length > 0 && (
            <p className="flex flex-wrap items-center gap-2">
              {t("build.alsoBuilding")}
              {others.map((other) => (
                <Button
                  key={other.id}
                  onClick={() => navigate(systemPath(other.id))}
                >
                  <SystemIcon system={other} />
                  {other.name}
                </Button>
              ))}
            </p>
          )}
        </div>
      )}
      <BuildDialog
        system={building && system ? system : null}
        host={building ?? undefined}
        onClose={() => setBuilding(null)}
      />
    </Page>
  );
}
