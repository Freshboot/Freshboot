import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AddBuildDialog } from "@/apps/AddBuildDialog";
import { AppSettings } from "@/apps/AppSettings";
import { buildLabel, useCanChange } from "@/apps/actions";
import { AppIcon } from "@/apps/app-icon";
import { BuildDetail } from "@/apps/BuildDetail";
import { FollowPanel } from "@/apps/FollowPanel";
import { AddButton } from "@/components/button";
import { DropZone } from "@/components/drop-zone";
import { EmptyState } from "@/components/empty-state";
import { AppsIcon, GearIcon, PackageIcon, SyncIcon } from "@/components/icons";
import { ListDetailLayout } from "@/components/layouts/layouts";
import { List, ListGroup, ListRow } from "@/components/list";
import { useLoad } from "@/data/use-load";
import { useIsMobile } from "@/hooks/use-mobile";
import { formatDate } from "@/lib/format";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import { pageOf } from "@/types/api";
import { App, Build } from "@/types/apps";

const SETTINGS = "settings";
const FOLLOW = "follow";

export function AppPage({ id }: { id: string }) {
  const { t } = useTranslation();
  const app = useLoad(`/apps/${id}`, App, ["app.changed", "app.deleted"]);
  const builds = useLoad(`/apps/${id}/builds?limit=200`, pageOf(Build), [
    "app.changed",
    "build.changed",
    "build.deleted",
  ]);
  const canChange = useCanChange();
  const isMobile = useIsMobile();
  const [chosen, setChosen] = useState<string | null>(null);
  const [adding, setAdding] = useState<File[] | null>(null);

  const crumbs = [
    { label: t("nav.apps"), path: "/apps", icon: <AppsIcon /> },
    { label: app.data?.name ?? "" },
  ];
  const error = app.error ?? builds.error;
  if (!app.data || !builds.data) {
    return (
      <Page crumbs={crumbs} docs="apps">
        <Waiting error={error} />
      </Page>
    );
  }
  const one = app.data;
  const all = builds.data.items;
  const change = canChange(one);
  // What pull requests try out is kept apart from the app's own builds.
  const own = all.filter((each) => each.ci?.pullRequest == null);
  const tried = all.filter((each) => each.ci?.pullRequest != null);
  const repos = new Set(tried.map((each) => each.ci?.repo.toLowerCase()));
  const newest = (own[0] ?? all[0])?.id ?? null;
  // A build that was deleted shows the newest one again.
  const shown =
    chosen === SETTINGS || chosen === FOLLOW
      ? chosen
      : (all.find((build) => build.id === chosen)?.id ?? newest);
  const build = all.find((each) => each.id === shown);

  const list = (
    <List label={t("apps.builds")} fill>
      {own.map((each) => (
        <ListRow
          key={each.id}
          icon={<PackageIcon />}
          title={buildLabel(t, each)}
          detail={
            each.state === "ready"
              ? [
                  // Two builds of one version and day would look the same.
                  ...(each.version === null
                    ? []
                    : [t("apps.buildNumber", { number: each.number })]),
                  formatDate(each.createdAt),
                ].join(" | ")
              : t(`apps.state.${each.state}`)
          }
          selected={!isMobile && shown === each.id}
          onSelect={() => setChosen(each.id)}
        />
      ))}
      {tried.length > 0 && (
        <ListGroup title={t("apps.ci.group")} count={tried.length}>
          {tried.map((each) => (
            <ListRow
              key={each.id}
              icon={<PackageIcon />}
              // With builds of two repositories the number alone says too little.
              title={`${repos.size > 1 ? each.ci!.repo : ""}#${each.ci!.pullRequest}`}
              detail={
                each.state === "ready"
                  ? (each.ci!.branch ?? buildLabel(t, each))
                  : t(`apps.state.${each.state}`)
              }
              selected={!isMobile && shown === each.id}
              onSelect={() => setChosen(each.id)}
            />
          ))}
        </ListGroup>
      )}
      {change && (
        <ListRow
          icon={<SyncIcon />}
          title={t("follow.title")}
          detail={one.follow?.repo}
          selected={!isMobile && shown === FOLLOW}
          onSelect={() => setChosen(FOLLOW)}
        />
      )}
      {change && (
        <ListRow
          icon={<GearIcon />}
          title={t("apps.settings.row")}
          selected={!isMobile && shown === SETTINGS}
          onSelect={() => setChosen(SETTINGS)}
        />
      )}
    </List>
  );

  return (
    <Page crumbs={crumbs} docs="apps">
      <DropZone
        onFiles={change ? setAdding : undefined}
        className="flex min-h-0 min-w-0 flex-1"
      >
        <ListDetailLayout
          listHeader={
            <div className="flex min-w-0 items-center gap-2">
              <AppIcon app={one} />
              <span className="min-w-0 flex-1 truncate font-strong">
                {t("apps.builds")}
              </span>
              {change && (
                <AddButton
                  label={t("apps.addBuild")}
                  variant="primary"
                  onClick={() => setAdding([])}
                />
              )}
            </div>
          }
          list={list}
          detail={
            <div className="flex flex-col gap-3 p-3">
              {shown === FOLLOW ? (
                <FollowPanel
                  app={one}
                  link={
                    all.find(({ source }) => source.repo !== null)?.source
                      .url ?? ""
                  }
                />
              ) : shown === SETTINGS ? (
                <AppSettings app={one} />
              ) : build ? (
                <BuildDetail
                  key={build.id}
                  build={build}
                  canChange={change}
                  onDeleted={() => {
                    setChosen(null);
                    builds.reload();
                  }}
                />
              ) : (
                <EmptyState icon={PackageIcon} title={t("apps.noBuild")} />
              )}
            </div>
          }
          showDetail={chosen !== null}
          onBack={() => setChosen(null)}
        />
      </DropZone>
      <AddBuildDialog
        app={{ id: one.id, name: one.name }}
        files={adding}
        onClose={() => setAdding(null)}
      />
    </Page>
  );
}
