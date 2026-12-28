import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AddBuildDialog } from "@/apps/AddBuildDialog";
import { newTestPath, useCanChange, useDeleteApp } from "@/apps/actions";
import { AppIcon } from "@/apps/app-icon";
import { AddButton } from "@/components/button";
import { DropZone } from "@/components/drop-zone";
import { EmptyState } from "@/components/empty-state";
import {
  AlertIcon,
  AppsIcon,
  BeakerIcon,
  PlusIcon,
  SyncIcon,
  TrashIcon,
} from "@/components/icons";
import { TableLayout } from "@/components/layouts/layouts";
import { Meter } from "@/components/meter";
import type { RowAction } from "@/components/row-actions";
import { SearchBox } from "@/components/search-box";
import { StatusBadge } from "@/components/status";
import { SystemIcon } from "@/components/system-icon";
import { Table } from "@/components/table";
import { live } from "@/data/live";
import { useCan } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { formatSize } from "@/lib/format";
import { testTones } from "@/lib/machines";
import { osOf } from "@/lib/os";
import { navigate } from "@/lib/router";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import { StorageUse, type App } from "@/types/apps";
import type { SystemOffer } from "@/types/tests";

/** One logo for each operating system the newest build has something for. */
function Covers({ app, systems }: { app: App; systems: SystemOffer[] | null }) {
  const { t } = useTranslation();
  const covered = app.covers.map((id) => ({
    id,
    form: systems?.find((system) => system.id === id)?.form ?? "desktop",
    name: systems?.find((system) => system.id === id)?.name ?? id,
  }));
  if (!covered.length) {
    return <span className="text-fg-dim">{t("apps.coversNone")}</span>;
  }
  const logos = new Map(covered.map((one) => [osOf(one.id) ?? one.id, one]));
  const names = covered.map(({ name }) => name).join(", ");
  return (
    <span className="flex items-center gap-2" title={names}>
      {[...logos.values()].map((system) => (
        <SystemIcon key={system.id} system={system} />
      ))}
      <span className="sr-only">{names}</span>
    </span>
  );
}

/** Marks an app that follows a repo. */
function Followed({ follow }: { follow: NonNullable<App["follow"]> }) {
  const { t } = useTranslation();
  const label = follow.failing
    ? t("follow.markFailing", { repo: follow.repo })
    : t("follow.mark", { repo: follow.repo });
  return (
    <span
      className={follow.failing ? "flex text-warn" : "flex text-fg-dim"}
      title={label}
    >
      {follow.failing ? <AlertIcon /> : <SyncIcon />}
      <span className="sr-only">{label}</span>
    </span>
  );
}

function Newest({ app }: { app: App }) {
  const { t } = useTranslation();
  const { newest } = app;
  if (!newest) return <span className="text-fg-dim">{t("apps.noBuild")}</span>;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="truncate">
        {newest.version ?? t("apps.buildNumber", { number: newest.number })}
      </span>
      {newest.state !== "ready" && (
        <StatusBadge tone={newest.state === "failed" ? "bad" : "info"}>
          {t(`apps.state.${newest.state}`)}
        </StatusBadge>
      )}
    </span>
  );
}

function Storage() {
  const { t } = useTranslation();
  const { data } = useLoad("/storage", StorageUse, [
    "app.changed",
    "app.deleted",
    "settings.changed",
  ]);
  if (!data) return null;
  const percent = data.limitBytes
    ? (100 * data.usedBytes) / data.limitBytes
    : 100;
  return (
    <span className="flex items-center gap-2 whitespace-nowrap text-small text-fg-dim">
      <Meter percent={percent} className="w-touch" />
      {t("apps.storage", {
        used: formatSize(data.usedBytes),
        limit: formatSize(data.limitBytes),
      })}
    </span>
  );
}

export function AppsPage() {
  const { t } = useTranslation();
  const member = useCan("member");
  const canChange = useCanChange();
  const remove = useDeleteApp();
  const apps = live.use((state) => state.apps);
  const systems = live.use((state) => state.systems);
  const error = live.use((state) => state.error);
  const [adding, setAdding] = useState<File[] | null>(null);
  const [addTo, setAddTo] = useState<App>();
  const [query, setQuery] = useState("");

  const open = (files: File[], app?: App) => {
    setAddTo(app);
    setAdding(files);
  };
  const add = member && (
    <AddButton
      label={t("apps.add.title")}
      variant="primary"
      onClick={() => open([])}
    />
  );
  const actionsOf = (app: App): RowAction[] => [
    {
      id: "open",
      label: t("apps.open"),
      icon: <AppsIcon />,
      onSelect: () => navigate(`/apps/${app.id}`),
    },
    ...(member && app.newest?.state === "ready"
      ? [
          {
            id: "test",
            label: t("nav.newTest"),
            icon: <BeakerIcon />,
            onSelect: () => navigate(newTestPath(app.newest!.id)),
          },
        ]
      : []),
    ...(canChange(app)
      ? [
          {
            id: "add",
            label: t("apps.addBuild"),
            icon: <PlusIcon />,
            onSelect: () => open([], app),
          },
          {
            id: "delete",
            label: t("common.delete"),
            icon: <TrashIcon />,
            danger: true,
            separator: true,
            onSelect: () => void remove(app),
          },
        ]
      : []),
  ];
  const needle = query.trim().toLowerCase();
  const rows = apps?.filter((app) => app.name.toLowerCase().includes(needle));

  return (
    <Page crumbs={[{ label: t("nav.apps"), icon: <AppsIcon /> }]} docs="apps">
      <DropZone
        onFiles={member ? (files) => open(files) : undefined}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {apps?.length === 0 ? (
          <EmptyState
            icon={AppsIcon}
            title={t("apps.empty")}
            hint={member ? t("apps.emptyHint") : t("apps.emptyViewer")}
            action={add}
          />
        ) : (
          <TableLayout
            actions={add}
            end={
              <>
                <Storage />
                <SearchBox
                  value={query}
                  onChange={setQuery}
                  placeholder={t("apps.search")}
                  className="w-list"
                />
              </>
            }
          >
            {rows ? (
              <Table
                label={t("nav.apps")}
                rows={rows}
                rowKey={(app) => app.id}
                openOnClick
                onRowOpen={(app) => navigate(`/apps/${app.id}`)}
                rowActions={actionsOf}
                state={
                  rows.length === 0 && (
                    <p className="p-3 text-fg-dim">{t("common.noResults")}</p>
                  )
                }
                columns={[
                  {
                    id: "name",
                    header: t("apps.app"),
                    cell: (app) => (
                      <span className="flex min-w-0 items-center gap-2">
                        <AppIcon app={app} />
                        <span className="truncate">{app.name}</span>
                        {app.follow && <Followed follow={app.follow} />}
                      </span>
                    ),
                    sortValue: (app) => app.name,
                    fill: true,
                    minWidth: 180,
                  },
                  {
                    id: "newest",
                    header: t("apps.newest"),
                    cell: (app) => <Newest app={app} />,
                    sortValue: (app) => app.newest?.createdAt,
                    width: 180,
                  },
                  {
                    id: "systems",
                    header: t("apps.systems"),
                    cell: (app) => <Covers app={app} systems={systems} />,
                    sortValue: (app) => app.covers.length,
                    // Room for one logo of each operating system.
                    width: 160,
                  },
                  {
                    id: "test",
                    header: t("apps.lastTest"),
                    cell: ({ lastTest }) =>
                      lastTest ? (
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate">{lastTest.name}</span>
                          <StatusBadge tone={testTones[lastTest.state]}>
                            {t(`tests.state.${lastTest.state}`)}
                          </StatusBadge>
                        </span>
                      ) : (
                        <span className="text-fg-dim">{t("apps.noTest")}</span>
                      ),
                    sortValue: (app) => app.lastTest?.createdAt,
                    width: 240,
                  },
                  {
                    id: "size",
                    header: t("apps.size"),
                    cell: (app) => formatSize(app.size),
                    sortValue: (app) => app.size,
                    align: "end",
                    width: 100,
                  },
                ]}
              />
            ) : (
              <Waiting error={error} />
            )}
          </TableLayout>
        )}
      </DropZone>
      <AddBuildDialog
        app={addTo && { id: addTo.id, name: addTo.name }}
        files={adding}
        onClose={() => setAdding(null)}
      />
    </Page>
  );
}
