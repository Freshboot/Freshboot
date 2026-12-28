import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Badge } from "@/components/badge";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import {
  BroadcastIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "@/components/icons";
import { ViewTabs } from "@/components/view-tabs";
import { onServerEvent } from "@/data/live";
import { useLoad } from "@/data/use-load";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatSize, formatTime } from "@/lib/format";
import { Sites, type MachineConnection, type Site } from "@/types/network";
import type { Machine, Test } from "@/types/tests";
import { choiceOf, conditionWords } from "./conditions";
import { NetworkMenu } from "./NetworkMenu";
import { useConnections } from "./use-connections";
import { VirtualList } from "./VirtualList";

/** Parts of one row, the way every view shows them. */
const join = (parts: (string | false | undefined)[]) =>
  parts.filter(Boolean).join(" | ");

function Verdict({ allowed, blocked }: { allowed: number; blocked: number }) {
  const { t } = useTranslation();
  if (blocked === 0) return null;
  return allowed === 0 ? (
    <Badge variant="error">{t("network.blocked")}</Badge>
  ) : (
    <Badge variant="warn">{t("network.partlyBlocked")}</Badge>
  );
}

export function SiteRow({ site }: { site: Site }) {
  const { t } = useTranslation();
  const count = site.allowed + site.blocked;
  return (
    <div className="flex min-w-0 flex-col px-3 py-1" data-slot="site">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate" title={site.site}>
          {site.site}
        </span>
        <Verdict allowed={site.allowed} blocked={site.blocked} />
      </div>
      <p className="break-words text-small text-fg-dim">
        {join([
          !site.named && t("network.noName"),
          t("network.times", { count }),
          t("network.received", { size: formatSize(site.bytesDown) }),
          t("network.sent", { size: formatSize(site.bytesUp) }),
        ])}
      </p>
      <p className="text-small text-fg-dim">
        {site.first === site.last
          ? formatTime(site.first)
          : t("network.fromTo", {
              first: formatTime(site.first),
              last: formatTime(site.last),
            })}
      </p>
      {site.reason && (
        <p className="break-words text-small text-fg-dim">{site.reason}</p>
      )}
    </div>
  );
}

function ConnectionRow({ one }: { one: MachineConnection }) {
  const { t } = useTranslation();
  const where = one.address.includes(":")
    ? `[${one.address}]:${one.port}`
    : `${one.address}:${one.port}`;
  return (
    <div className="flex min-w-0 flex-col px-3 py-1" data-slot="connection">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate" title={one.name ?? where}>
          {one.name ?? where}
        </span>
        <Verdict allowed={one.allowed ? 1 : 0} blocked={one.allowed ? 0 : 1} />
      </div>
      <p className="break-all text-small text-fg-dim">
        {join([formatTime(one.at), one.protocol.toUpperCase(), where])}
      </p>
      <p className="break-words text-small text-fg-dim">
        {join([
          t("network.received", { size: formatSize(one.bytesDown) }),
          t("network.sent", { size: formatSize(one.bytesUp) }),
          one.reason,
        ])}
      </p>
    </div>
  );
}

type Row = { key: string; content: () => ReactNode };

/** The sites of a machine, with what the system itself does folded away. */
function useSiteRows(machine: string): {
  rows: Row[] | null;
  error: string | null;
  dropped: number;
} {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { data, error, reload } = useLoad(`/machines/${machine}/sites`, Sites);
  useEffect(
    () =>
      onServerEvent("connections.changed", (news) => {
        if (news.machine === machine) reload();
      }),
    [machine, reload],
  );
  if (!data) return { rows: null, error, dropped: 0 };
  const row = (site: Site): Row => ({
    key: `${site.named}:${site.site}`,
    content: () => <SiteRow site={site} />,
  });
  const own = data.sites.filter(({ system }) => system);
  const rows = data.sites.filter(({ system }) => !system).map(row);
  if (own.length > 0) {
    rows.push({
      key: "own",
      content: () => (
        <div className="p-2">
          <Button
            variant="ghost"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
            {t("network.own_traffic", { count: own.length })}
          </Button>
        </div>
      ),
    });
    if (open) rows.push(...own.map(row));
  }
  if (data.sites.length > 0 && !data.separated) {
    rows.push({
      key: "mixed",
      content: () => (
        <p className="px-3 py-1 text-small text-fg-dim">
          {t("network.notSeparated")}
        </p>
      ),
    });
  }
  return { rows, error, dropped: data.dropped };
}

/** The connection of one machine and what it talked to. */
export function MachineNetwork({
  test,
  machine,
  canChange,
}: {
  test: Test;
  machine: Machine;
  canChange: boolean;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<"sites" | "all">("sites");
  const closed = machine.state.state === "closed";
  const others = test.machines.some(
    (one) => one.id !== machine.id && one.endedAt === null,
  );
  const words = conditionWords(t, machine.network.conditions);
  const allowed = machine.privateAccess
    .map(({ address, ports }) =>
      ports.length ? `${address} (${ports.join(", ")})` : address,
    )
    .join(", ");
  const everywhere = async () => {
    try {
      await send("PUT", `/tests/${test.id}/network`, machine.network);
      toast.success(t("network.everyDone"));
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
  };
  const header = (
    <div className="flex flex-col gap-2 p-3">
      {canChange && !closed && (
        <div className="flex flex-wrap items-center gap-2">
          <NetworkMenu
            path={`/machines/${machine.id}`}
            network={machine.network}
            title={t("network.menu")}
          >
            <Button>
              <BroadcastIcon />
              {t(`network.choices.${choiceOf(machine.network)}`)}
              <ChevronDownIcon />
            </Button>
          </NetworkMenu>
          {others && (
            <Button onClick={() => void everywhere()}>
              {t("network.every")}
            </Button>
          )}
        </div>
      )}
      {words.length > 0 && (
        <p className="text-small text-fg-dim">{words.join(" | ")}</p>
      )}
      {allowed && (
        <p className="break-words text-small text-warn">
          {t("network.privateAccess", { list: allowed })}
        </p>
      )}
      <ViewTabs
        label={t("network.views")}
        tabs={[
          { id: "sites", label: t("network.sites") },
          { id: "all", label: t("network.all") },
        ]}
        value={view}
        onChange={setView}
      />
      <p className="text-small text-fg-dim">{t("network.unseen")}</p>
    </div>
  );
  return view === "sites" ? (
    <SiteList machine={machine.id} header={header} />
  ) : (
    <ConnectionList machine={machine.id} header={header} />
  );
}

function SiteList({ machine, header }: { machine: string; header: ReactNode }) {
  const { t } = useTranslation();
  const { rows, error, dropped } = useSiteRows(machine);
  return (
    <Listed
      header={header}
      rows={rows}
      error={error}
      dropped={dropped}
      empty={t("network.empty")}
    />
  );
}

function ConnectionList({
  machine,
  header,
}: {
  machine: string;
  header: ReactNode;
}) {
  const { t } = useTranslation();
  const { list, error } = useConnections(machine);
  return (
    <Listed
      header={header}
      rows={
        list &&
        list.map((one) => ({
          key: `${one.run}:${one.id}`,
          content: () => <ConnectionRow one={one} />,
        }))
      }
      error={error}
      dropped={0}
      empty={t("network.empty")}
    />
  );
}

function Listed({
  header,
  rows,
  error,
  dropped,
  empty,
}: {
  header: ReactNode;
  rows: Row[] | null;
  error: string | null;
  dropped: number;
  empty: string;
}) {
  const { t } = useTranslation();
  return (
    <VirtualList
      label={t("network.title")}
      header={
        <>
          {header}
          {error && <p className="px-3 text-small text-error">{error}</p>}
          {dropped > 0 && (
            <p className="px-3 text-small text-warn">
              {t("network.dropped", { count: dropped })}
            </p>
          )}
        </>
      }
      rows={rows ?? []}
      empty={rows === null ? null : <EmptyState title={empty} />}
    />
  );
}
