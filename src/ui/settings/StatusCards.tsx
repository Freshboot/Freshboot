import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { CopyLine } from "@/components/copy-line";
import { Facts } from "@/components/facts";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { DownloadIcon } from "@/components/icons";
import { Meter } from "@/components/meter";
import { SecretDialog } from "@/components/secret-dialog";
import { SectionCard } from "@/components/section-card";
import { useConfirm } from "@/components/surface/surface-hooks";
import { useLoad } from "@/data/use-load";
import { useNow } from "@/hooks/use-now";
import { ask, send } from "@/lib/api";
import { formatDateTime, formatDuration, formatSize } from "@/lib/format";
import { download } from "@/machines/use-machine-actions";
import { attempt } from "@/settings/save";
import { Metrics, MetricsToken, ServerInfo } from "@/types/server-info";

/** The version, how long it runs and what takes the disk. */
export function StatusCard() {
  const { t } = useTranslation();
  const { data, error } = useLoad("/server", ServerInfo);
  const now = useNow(!!data);
  const used = data ? data.disk.totalBytes - data.disk.freeBytes : 0;
  return (
    <SectionCard title={t("status.title")}>
      {error && <ErrorLine>{error}</ErrorLine>}
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data && (
        <>
          <Facts
            className="-mx-3 -mt-3"
            endLine
            facts={[
              { label: t("status.version"), value: data.version },
              {
                label: t("status.uptime"),
                value: t("status.since", {
                  duration: formatDuration(
                    Math.max(0, now - Date.parse(data.startedAt)),
                  ),
                  time: formatDateTime(data.startedAt),
                }),
              },
              ...data.uses.map(({ kind, bytes }) => ({
                key: kind,
                label: t(`status.kinds.${kind}`),
                value: formatSize(bytes),
              })),
            ]}
          />
          <Meter
            label={t("status.disk")}
            percent={(100 * used) / data.disk.totalBytes}
            value={t("hosts.use.free", {
              free: formatSize(data.disk.freeBytes),
              all: formatSize(data.disk.totalBytes),
            })}
          />
        </>
      )}
    </SectionCard>
  );
}

export function DiagnosticsCard() {
  const { t } = useTranslation();
  return (
    <SectionCard
      title={t("diagnostics.title")}
      help={{ core: "troubleshooting" }}
    >
      <p className="text-fg-dim">{t("diagnostics.hint")}</p>
      <FormActions>
        <Button onClick={() => download("/api/v1/server/diagnostics")}>
          <DownloadIcon />
          {t("diagnostics.download")}
        </Button>
      </FormActions>
    </SectionCard>
  );
}

export function MetricsCard() {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const { data, error, reload } = useLoad("/server/metrics", Metrics);
  const [token, setToken] = useState<string | null>(null);

  const turnOn = async () => {
    if (data?.on) {
      const yes = await confirm({
        title: t("metrics.newTitle"),
        description: t("metrics.newHint"),
        confirmLabel: t("metrics.new"),
      });
      if (!yes) return;
    }
    await attempt(t, async () => {
      const path = "/server/metrics";
      setToken((await ask("POST", path, undefined, MetricsToken)).token);
    });
    reload();
  };
  const turnOff = async () => {
    await attempt(t, () => send("DELETE", "/server/metrics"));
    reload();
  };

  return (
    <SectionCard title={t("metrics.title")} help={{ core: "metrics" }}>
      <p className="text-fg-dim">{t("metrics.hint")}</p>
      {error && <ErrorLine>{error}</ErrorLine>}
      {data?.on && (
        <>
          <FormRow label={t("metrics.address")}>
            <CopyLine value={`${window.location.origin}/metrics`} />
          </FormRow>
          <FormRow label={t("metrics.token")}>
            <p>
              {data.since &&
                t("metrics.made", { time: formatDateTime(data.since) })}
            </p>
          </FormRow>
        </>
      )}
      {data && (
        <FormActions>
          <Button onClick={() => void turnOn()}>
            {t(data.on ? "metrics.new" : "metrics.turnOn")}
          </Button>
          {data.on && (
            <Button onClick={() => void turnOff()}>
              {t("metrics.turnOff")}
            </Button>
          )}
        </FormActions>
      )}
      <SecretDialog
        title={t("metrics.secretTitle")}
        hint={t("metrics.secretHint")}
        value={token}
        onClose={() => setToken(null)}
      />
    </SectionCard>
  );
}
