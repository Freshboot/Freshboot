import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import {
  DeviceDesktopIcon,
  InfoIcon,
  LogIcon,
  PackageIcon,
  StopIcon,
  SyncIcon,
  TrashIcon,
} from "@/components/icons";
import { TableLayout } from "@/components/layouts/layouts";
import type { RowAction } from "@/components/row-actions";
import { SectionCard } from "@/components/section-card";
import { StatusBadge, type StatusTone } from "@/components/status";
import { useConfirm } from "@/components/surface/surface-hooks";
import { Switch } from "@/components/switch";
import { SystemIcon } from "@/components/system-icon";
import { Table } from "@/components/table";
import { live } from "@/data/live";
import { useCan } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatSize } from "@/lib/format";
import { isOpen } from "@/lib/machines";
import { navigate } from "@/lib/router";
import {
  daysLeft,
  readiness,
  type Readiness,
  type SystemHost,
} from "@/lib/systems";
import { date } from "@/lib/time";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import {
  cancelBuild,
  deleteSystem,
  startBuild,
  systemPath,
} from "@/systems/api";
import { BuildDialog } from "@/systems/BuildDialog";
import { HostChecks } from "@/systems/HostChecks";
import { SizesDialog } from "@/systems/SizesDialog";
import type { Host } from "@/types/api";
import { Settings } from "@/types/settings";
import type { SystemOffer } from "@/types/tests";

type State = Readiness | "updating" | "update_failed";

const TONES: Record<State, StatusTone> = {
  ready: "ok",
  building: "info",
  updating: "info",
  failed: "bad",
  update_failed: "warn",
  not_built: "idle",
  no_host: "warn",
};

/** Like readiness, and it also says what happens to one that is there. */
function stateOf(system: SystemOffer): State {
  const state = readiness(system);
  if (state !== "ready") return state;
  if (system.hosts.some((host) => host.build)) return "updating";
  if (system.hosts.some((host) => host.error)) return "update_failed";
  return state;
}

const hasIt = ({ hosts }: SystemOffer) =>
  hosts.filter((host) => host.state === "ready");

const diskMb = (system: SystemOffer) =>
  system.hosts.reduce((sum, host) => sum + (host.diskMb ?? 0), 0);

const builtAt = (system: SystemOffer) =>
  hasIt(system)
    .flatMap((host) => host.builtAt ?? [])
    .sort()
    .at(-1);

/** What an admin, or somebody who only looks, can do with each system. */
function useActions() {
  const { t } = useTranslation();
  const admin = useCan("admin");
  const confirm = useConfirm();
  const tests = live.use((state) => state.tests);
  const [building, setBuilding] = useState<string | null>(null);
  const [sizes, setSizes] = useState<string | null>(null);

  const onEach = async (
    hosts: SystemHost[],
    act: (host: string) => Promise<void>,
  ) => {
    try {
      for (const host of hosts) await act(host.id);
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
  };
  const openMachines = (system: SystemOffer) =>
    (tests ?? [])
      .flatMap((test) => test.machines)
      .filter((machine) => isOpen(machine) && machine.system.id === system.id)
      .length;

  const refresh = async (system: SystemOffer, hosts: SystemHost[]) => {
    const yes = await confirm({
      title: t("systems.refresh.title", { name: system.name }),
      description: t("systems.refresh.hint"),
      confirmLabel: t("systems.refresh.confirm"),
    });
    if (!yes) return;
    await onEach(hosts, (host) =>
      startBuild(host, system.id, { refresh: true }),
    );
    navigate(systemPath(system.id));
  };
  const remove = async (system: SystemOffer, hosts: SystemHost[]) => {
    const used = openMachines(system);
    if (used) {
      toast.error(t("systems.delete.used", { count: used }));
      return;
    }
    const yes = await confirm({
      title: t("systems.delete.title", { name: system.name }),
      description: t("systems.delete.hint", {
        hosts: hosts.map((host) => host.name).join(", "),
      }),
      confirmLabel: t("common.delete"),
    });
    if (yes) await onEach(hosts, (host) => deleteSystem(host, system.id));
  };

  const actions = (system: SystemOffer): RowAction[] => {
    const connected = system.hosts.filter((host) => host.connected);
    const busy = connected.filter((host) => host.build);
    const ready = connected.filter(
      (host) => host.state === "ready" && !host.build,
    );
    const open = connected.filter(
      (host) => host.state !== "ready" && !host.build,
    );
    const failed = open.some((host) => host.error);
    const list: (RowAction | false)[] = [
      {
        id: "show",
        label: t(busy.length ? "build.watch" : "systems.actions.show"),
        icon: <LogIcon />,
        onSelect: () => navigate(systemPath(system.id)),
      },
      admin &&
        open.length > 0 && {
          id: "build",
          label: t(failed ? "build.again" : "build.start"),
          icon: <PackageIcon />,
          onSelect: () => setBuilding(system.id),
        },
      admin &&
        busy.length > 0 && {
          id: "cancel",
          label: t("build.cancel"),
          icon: <StopIcon />,
          onSelect: () =>
            void onEach(busy, (host) => cancelBuild(host, system.id)),
        },
      admin &&
        ready.length > 0 && {
          id: "refresh",
          label: t("systems.refresh.action"),
          icon: <SyncIcon />,
          onSelect: () => void refresh(system, ready),
        },
      admin &&
        ready.length > 0 && {
          id: "rebuild",
          label: t("build.rebuild"),
          icon: <PackageIcon />,
          onSelect: () => setBuilding(system.id),
        },
      {
        id: "sizes",
        label: t("systems.actions.sizes"),
        icon: <InfoIcon />,
        onSelect: () => setSizes(system.id),
      },
      admin &&
        ready.length > 0 && {
          id: "delete",
          label: t("common.delete"),
          icon: <TrashIcon />,
          danger: true,
          separator: true,
          onSelect: () => void remove(system, ready),
        },
    ];
    return list.filter((action) => action !== false);
  };
  return { actions, openMachines, building, setBuilding, sizes, setSizes };
}

/** Builds that did not work, each with why. */
function Problems({ systems }: { systems: SystemOffer[] }) {
  const { t } = useTranslation();
  const failed = systems.flatMap((system) =>
    system.hosts
      .filter((host) => host.error && !host.build)
      .map((host) => ({ system, host })),
  );
  if (!failed.length) return null;
  return (
    <SectionCard title={t("systems.problems")} className="shrink-0">
      <ul className="flex flex-col gap-3">
        {failed.map(({ system, host }) => (
          <li
            key={`${system.id}:${host.id}`}
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <div className="min-w-0">
              <p className="font-strong">
                {t("systems.problem", { name: system.name, host: host.name })}
              </p>
              <p className="break-words">{host.error!.message}</p>
            </div>
            <Button onClick={() => navigate(systemPath(system.id))}>
              {t("systems.showLog")}
            </Button>
          </li>
        ))}
      </ul>
    </SectionCard>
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
      {facts && <HostChecks facts={facts} />}
    </li>
  );
}

/** Rebuilds on a schedule, for every system at once. */
function MonthlyUpdates() {
  const { t } = useTranslation();
  const id = useId();
  const { data, reload } = useLoad("/settings", Settings, ["settings.changed"]);
  if (!data) return null;
  const save = async (on: boolean) => {
    try {
      await ask(
        "PATCH",
        "/settings",
        { "systems.monthlyUpdates": on },
        Settings,
      );
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    reload();
  };
  return (
    <span className="flex items-center gap-2">
      <label htmlFor={id} title={t("systems.updates.monthlyHint")}>
        {t("systems.updates.monthly")}
      </label>
      <Switch
        id={id}
        aria-describedby={`${id}-hint`}
        checked={data["systems.monthlyUpdates"]}
        onCheckedChange={(on) => void save(on)}
      />
      <span id={`${id}-hint`} className="sr-only">
        {t("systems.updates.monthlyHint")}
      </span>
    </span>
  );
}

export function SystemsPage() {
  const { t } = useTranslation();
  const admin = useCan("admin");
  const systems = live.use((state) => state.systems);
  const hosts = live.use((state) => state.hosts);
  const error = live.use((state) => state.error);
  const { actions, openMachines, building, setBuilding, sizes, setSizes } =
    useActions();
  const find = (id: string | null) =>
    systems?.find((system) => system.id === id) ?? null;
  const nothingBuilt = systems?.every((system) => !hasIt(system).length);
  return (
    <Page crumbs={[{ label: t("nav.systems"), icon: <DeviceDesktopIcon /> }]}>
      {!systems ? (
        <Waiting error={error} />
      ) : (
        <TableLayout
          actions={
            admin && nothingBuilt && systems.length > 0 ? (
              <Button variant="primary" onClick={() => navigate("/welcome")}>
                {t("systems.firstRun")}
              </Button>
            ) : undefined
          }
          end={admin ? <MonthlyUpdates /> : undefined}
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {systems.length === 0 ? (
              <EmptyState
                title={t("systems.empty")}
                hint={t("systems.emptyHint")}
              />
            ) : (
              <Table
                label={t("nav.systems")}
                className="shrink-0"
                rows={systems}
                rowKey={(system) => system.id}
                rowActions={actions}
                onRowOpen={(system) => navigate(systemPath(system.id))}
                openOnClick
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
                      const state = stateOf(system);
                      return (
                        <StatusBadge tone={TONES[state]}>
                          {t(`systems.state.${state}`)}
                        </StatusBadge>
                      );
                    },
                    sortValue: stateOf,
                    width: 140,
                  },
                  {
                    id: "hosts",
                    header: t("systems.hosts"),
                    cell: (system) =>
                      hasIt(system)
                        .map((host) => host.name)
                        .join(", "),
                    width: 130,
                    dim: true,
                  },
                  {
                    id: "disk",
                    header: t("systems.disk"),
                    cell: (system) =>
                      diskMb(system)
                        ? formatSize(diskMb(system) * 1024 * 1024)
                        : "",
                    sortValue: diskMb,
                    width: 90,
                    dim: true,
                  },
                  {
                    id: "built",
                    header: t("systems.built"),
                    cell: (system) => {
                      const at = builtAt(system);
                      return at ? date(at) : "";
                    },
                    sortValue: builtAt,
                    width: 120,
                    dim: true,
                  },
                  {
                    id: "support",
                    header: t("systems.support"),
                    cell: ({ supportEndsAt, hosts }) => {
                      // The host that runs out first.
                      const ends = hosts
                        .flatMap((host) => host.expiresAt ?? [])
                        .sort()[0];
                      if (ends) {
                        return (
                          <span className="text-warn">
                            {t("build.evaluation", { count: daysLeft(ends) })}
                          </span>
                        );
                      }
                      return !supportEndsAt ? (
                        ""
                      ) : Date.parse(supportEndsAt) < Date.now() ? (
                        <span className="text-warn">
                          {t("systems.supportEnded", {
                            date: date(supportEndsAt),
                          })}
                        </span>
                      ) : (
                        date(supportEndsAt)
                      );
                    },
                    sortValue: (system) => system.supportEndsAt,
                    width: 130,
                    dim: true,
                  },
                  {
                    id: "open",
                    header: t("systems.open"),
                    cell: openMachines,
                    sortValue: openMachines,
                    width: 80,
                    align: "end",
                  },
                ]}
              />
            )}
            <div className="flex shrink-0 flex-col gap-3 p-3">
              <Problems systems={systems} />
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
          </div>
        </TableLayout>
      )}
      <BuildDialog system={find(building)} onClose={() => setBuilding(null)} />
      <SizesDialog system={find(sizes)} onClose={() => setSizes(null)} />
    </Page>
  );
}
