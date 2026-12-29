import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { buildLabel, newTestPath } from "@/apps/actions";
import { Button, IconButton } from "@/components/button";
import { Card } from "@/components/card";
import { Facts, type Fact } from "@/components/facts";
import { ErrorLine, FormRow } from "@/components/form-row";
import {
  BeakerIcon,
  CopyIcon,
  PackageIcon,
  TrashIcon,
} from "@/components/icons";
import { JobProgress } from "@/components/job-progress";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { StatusBadge, type StatusTone } from "@/components/status";
import { useConfirm } from "@/components/surface/surface-hooks";
import { Table } from "@/components/table";
import { live } from "@/data/live";
import { useCan } from "@/data/session";
import { ask, send } from "@/lib/api";
import { copyToClipboard } from "@/lib/clipboard";
import { formatDateTime, formatSize } from "@/lib/format";
import { navigate } from "@/lib/router";
import { ShareButton } from "@/share/ShareButton";
import { attempt } from "@/settings/save";
import {
  Build,
  type BuildCi,
  type BuildFile,
  type BuildFileState,
} from "@/types/apps";

const FILE_TONES: Record<BuildFileState, StatusTone> = {
  remote: "idle",
  fetching: "info",
  ready: "ok",
  failed: "bad",
};

const AUTOMATIC = "automatic";

/** Which file each system gets, why, and a way to say otherwise. */
function Picks({ build, canChange }: { build: Build; canChange: boolean }) {
  const { t } = useTranslation();
  const systems = live.use((state) => state.systems);
  const nameOf = (id: string) =>
    systems?.find((system) => system.id === id)?.name ?? id;
  const pick = (system: string, file: string) =>
    void attempt(t, () =>
      ask(
        "PUT",
        `/builds/${build.id}/picks/${system}`,
        { file: file === AUTOMATIC ? null : file },
        Build,
      ),
    );
  const picks = [...build.picks].sort(
    (a, b) => Number(!a.file) - Number(!b.file),
  );
  return (
    <SectionCard title={t("apps.picks.title")} className="shrink-0">
      {build.url !== null ? (
        <p className="break-all">{t("apps.picks.web", { url: build.url })}</p>
      ) : (
        picks.map(({ system, file, why, chosen }) => {
          const picked = build.files.find((one) => one.id === file);
          return (
            <FormRow key={system} label={nameOf(system)} hint={why}>
              {canChange ? (
                <Select
                  value={chosen && file ? file : AUTOMATIC}
                  onValueChange={(value) => pick(system, value)}
                  options={[
                    {
                      value: AUTOMATIC,
                      label: chosen
                        ? t("apps.picks.automatic")
                        : (picked?.name ?? t("apps.picks.none")),
                    },
                    ...build.files
                      .filter((one) => chosen || one.id !== file)
                      .map((one) => ({ value: one.id, label: one.name })),
                  ]}
                />
              ) : (
                <p className="min-w-0 truncate">
                  {picked?.name ?? t("apps.picks.none")}
                </p>
              )}
            </FormRow>
          );
        })
      )}
    </SectionCard>
  );
}

function Files({ build }: { build: Build }) {
  const { t } = useTranslation();
  const copy = async (file: BuildFile) => {
    if (await copyToClipboard(file.sha256!)) toast.success(t("common.copied"));
  };
  const kindOf = ({ info }: BuildFile) =>
    info.installer && info.installer !== "program"
      ? `${info.kind} | ${t(`apps.installer.${info.installer}`)}`
      : info.kind;
  return (
    <Card
      as="section"
      title={t("apps.files.title")}
      titleAs="h2"
      flush
      scroll={false}
      className="shrink-0"
    >
      <Table
        label={t("apps.files.title")}
        rows={build.files}
        rowKey={(file) => file.id}
        rowActions={(file) =>
          file.sha256
            ? [
                {
                  id: "copy",
                  label: t("apps.files.copyHash"),
                  icon: <CopyIcon />,
                  onSelect: () => void copy(file),
                },
              ]
            : []
        }
        columns={[
          {
            id: "name",
            header: t("apps.files.name"),
            cell: (file) => (
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate" dir="ltr">
                  {file.name}
                </span>
                {file.state !== "ready" && (
                  <StatusBadge tone={FILE_TONES[file.state]}>
                    {t(`apps.files.state.${file.state}`)}
                  </StatusBadge>
                )}
              </span>
            ),
            sortValue: (file) => file.name,
            title: (file) => file.error?.message ?? file.name,
            fill: true,
            minWidth: 220,
          },
          {
            id: "kind",
            header: t("apps.files.kind"),
            cell: kindOf,
            width: 130,
          },
          {
            id: "arch",
            header: t("apps.files.arch"),
            cell: (file) => file.info.arch ?? t("apps.unknown"),
            width: 100,
          },
          {
            id: "size",
            header: t("apps.size"),
            cell: (file) =>
              file.size === null ? t("apps.unknown") : formatSize(file.size),
            sortValue: (file) => file.size,
            align: "end",
            width: 90,
          },
          {
            id: "hash",
            header: t("apps.files.hash"),
            cell: (file) => file.sha256?.slice(0, 12) ?? "",
            title: (file) => file.sha256 ?? undefined,
            mono: true,
            width: 120,
          },
          {
            id: "from",
            header: t("apps.from"),
            cell: (file) => file.url ?? t("apps.source.upload"),
            title: (file) => file.url ?? undefined,
            dim: true,
            width: 220,
          },
        ]}
      />
    </Card>
  );
}

/** Where a build a CI job made came from. */
function ciFacts(t: TFunction, ci: BuildCi): Fact[] {
  const link = (text: string) =>
    ci.url === null ? (
      text
    ) : (
      <a
        className="text-link hover:underline"
        href={ci.url}
        target="_blank"
        rel="noreferrer"
      >
        {text}
      </a>
    );
  const facts: Fact[] = [];
  if (ci.pullRequest !== null) {
    facts.push({
      label: t("apps.ci.pullRequest"),
      value: link(`#${ci.pullRequest}`),
    });
  }
  facts.push({ label: t("apps.ci.repo"), value: ci.repo, mono: true });
  if (ci.branch !== null) {
    facts.push({ label: t("apps.ci.branch"), value: ci.branch, mono: true });
  }
  if (ci.commit !== null) {
    const commit = ci.commit.slice(0, 12);
    facts.push({
      label: t("apps.ci.commit"),
      value: ci.pullRequest === null ? link(commit) : commit,
      mono: true,
    });
  }
  if (ci.author !== null) {
    facts.push({ label: t("apps.ci.author"), value: ci.author });
  }
  return facts;
}

export function BuildDetail({
  build,
  canChange,
  onDeleted,
}: {
  build: Build;
  canChange: boolean;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const member = useCan("member");
  const confirm = useConfirm();
  const label = buildLabel(t, build);

  const remove = async () => {
    const yes = await confirm({
      title: t("apps.deleteBuildTitle", { name: label }),
      description: t("apps.deleteBuildHint"),
      confirmLabel: t("common.delete"),
    });
    if (!yes) return;
    const done = await attempt(
      t,
      () => send("DELETE", `/builds/${build.id}`),
      t("apps.buildDeleted"),
    );
    if (done) onDeleted();
  };

  const { source, progress } = build;
  const from =
    source.kind === "upload"
      ? t("apps.source.upload")
      : source.repo !== null
        ? [source.repo, source.tag].filter(Boolean).join(" @ ")
        : source.url;
  // Files of a release that no system needs stay where they are.
  const size = build.files
    .filter(({ state }) => state !== "remote")
    .reduce((sum, file) => sum + (file.size ?? 0), 0);
  const facts: Fact[] = [
    {
      label: t("apps.added"),
      // A phone is too narrow for the date and time on one line.
      value: (
        <span className="whitespace-normal">
          {formatDateTime(build.createdAt)}
        </span>
      ),
    },
    { label: t("apps.by"), value: build.by?.name ?? t("apps.unknown") },
    { label: t("apps.from"), value: from, mono: source.kind !== "upload" },
    ...(build.url === null
      ? [{ label: t("apps.size"), value: formatSize(size) }]
      : []),
    ...(build.ci ? ciFacts(t, build.ci) : []),
  ];

  return (
    <>
      <Card
        as="section"
        title={t("apps.buildTitle", { name: label })}
        titleAs="h2"
        flush
        scroll={false}
        className="shrink-0"
        actions={
          <>
            {member && (
              <Button
                variant="primary"
                disabled={build.state !== "ready"}
                onClick={() => navigate(newTestPath(build.id))}
              >
                <BeakerIcon />
                {t("nav.newTest")}
              </Button>
            )}
            {member && build.state === "ready" && <ShareButton build={build} />}
            {canChange && (
              <IconButton
                label={t("apps.deleteBuild")}
                onClick={() => void remove()}
              >
                <TrashIcon />
              </IconButton>
            )}
          </>
        }
      >
        {build.error && (
          <ErrorLine className="p-3">{build.error.message}</ErrorLine>
        )}
        {build.state === "fetching" && (
          <div className="flex flex-col gap-1 p-3">
            <p role="status">{t("apps.state.fetching")}</p>
            <JobProgress
              label={t("apps.state.fetching")}
              percent={
                progress?.total
                  ? Math.round((100 * progress.done) / progress.total)
                  : null
              }
            />
          </div>
        )}
        <Facts facts={facts} />
      </Card>
      {build.notes && (
        <Card
          as="section"
          title={t("apps.notes")}
          titleAs="h2"
          icon={<PackageIcon />}
          maxBodyHeight={240}
          className="shrink-0"
        >
          <p className="break-words whitespace-pre-wrap">{build.notes}</p>
        </Card>
      )}
      {build.state !== "failed" && (
        <Picks build={build} canChange={canChange} />
      )}
      {build.files.length > 0 && <Files build={build} />}
    </>
  );
}
