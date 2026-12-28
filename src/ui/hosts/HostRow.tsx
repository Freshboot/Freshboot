import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/button";
import { CopyLine } from "@/components/copy-line";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/dialog";
import { ErrorLine, FormRow } from "@/components/form-row";
import { PencilIcon, StopIcon, SyncIcon, TrashIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { Meter } from "@/components/meter";
import { RowMenuButton, type RowAction } from "@/components/row-actions";
import { StatusBadge, StatusDot } from "@/components/status";
import { useConfirm } from "@/components/surface/surface-hooks";
import { live } from "@/data/live";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatSize } from "@/lib/format";
import { isOpen } from "@/lib/machines";
import { dateTime } from "@/lib/time";
import { HostChecks } from "@/systems/HostChecks";
import { BUILTIN_HOST, type Host } from "@/types/api";

const size = (mb: number) => formatSize(mb * 1024 * 1024);

function HostForm({ host, onClose }: { host: Host; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(host.name);
  const [most, setMost] = useState(String(host.maxMachines ?? ""));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const change = { name: name.trim(), maxMachines: Number(most) || null };
      await send("PATCH", `/hosts/${host.id}`, change);
      onClose();
    } catch (problem) {
      setFailed(errorText(t, problem));
      setBusy(false);
    }
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={save}>
      <FormRow label={t("hosts.name")}>
        <Input
          autoFocus
          maxLength={100}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </FormRow>
      <FormRow label={t("hosts.most")} hint={t("hosts.mostHint")}>
        <Input
          type="number"
          min={1}
          max={1000}
          value={most}
          onChange={(event) => setMost(event.target.value)}
        />
      </FormRow>
      {failed && <ErrorLine>{failed}</ErrorLine>}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button
          type="submit"
          variant="primary"
          busy={busy}
          disabled={!name.trim()}
        >
          {t("common.save")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** How much room there is for machines, without what the server keeps for itself
 * and what is claimed. Nobody knows while it is not connected. */
function Usage({ host }: { host: Host }) {
  const { t } = useTranslation();
  const { facts, health } = host;
  if (!facts || !health || host.state !== "connected") return null;
  const room = (id: "memory" | "disk", all: number, free: number) => (
    <Meter
      label={t(`hosts.use.${id}`)}
      percent={all ? (100 * (all - free)) / all : null}
      value={t("hosts.use.room", { free: size(free) })}
    />
  );
  return (
    <div className="grid w-full grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-3">
      <Meter label={t("hosts.use.cpu")} percent={health.cpuPercent} />
      {room("memory", facts.memoryMb, health.memoryFreeMb)}
      {room("disk", facts.diskMb, health.diskFreeMb)}
    </div>
  );
}

function Update({ update }: { update: NonNullable<Host["update"]> }) {
  const { t } = useTranslation();
  const { of, needed, command } = update;
  return (
    <div className="flex w-full items-baseline gap-2">
      <StatusDot tone={needed ? "bad" : "warn"} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p>{t(`hosts.update.${of}${needed ? "Needed" : ""}`)}</p>
        {command && (
          <>
            <CopyLine value={command} wrap />
            <p className="text-small text-fg-dim">{t("hosts.update.hint")}</p>
          </>
        )}
      </div>
    </div>
  );
}

/** One host with its real numbers and what an admin can do with it. */
export function HostRow({ host }: { host: Host }) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const tests = live.use((state) => state.tests);
  const [editing, setEditing] = useState(false);
  const { facts, health, state } = host;
  const connected = state === "connected";
  const isBuiltin = host.id === BUILTIN_HOST;

  const attempt = async (change: () => Promise<void>) => {
    try {
      await change();
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
  };
  const turn = (enabled: boolean) =>
    attempt(() => send("PATCH", `/hosts/${host.id}`, { enabled }));
  const remove = async () => {
    const count = (tests ?? [])
      .flatMap(({ machines }) => machines)
      .filter((one) => one.host?.id === host.id && isOpen(one)).length;
    const yes = await confirm({
      title: t("hosts.remove.title", { name: host.name }),
      description: [
        ...(count ? [t("hosts.remove.open", { count })] : []),
        t("hosts.remove.hint"),
      ].join(". "),
      confirmLabel: t("hosts.remove.confirm"),
    });
    if (yes) {
      await attempt(() => send("DELETE", `/hosts/${host.id}?close=true`));
    }
  };

  const actions: RowAction[] = [
    {
      id: "edit",
      label: t("hosts.edit"),
      icon: <PencilIcon />,
      onSelect: () => setEditing(true),
    },
    host.enabled
      ? {
          id: "pause",
          label: t("hosts.pause"),
          icon: <StopIcon />,
          onSelect: () => void turn(false),
        }
      : {
          id: "resume",
          label: t("hosts.resume"),
          icon: <SyncIcon />,
          onSelect: () => void turn(true),
        },
    ...(isBuiltin
      ? []
      : [
          {
            id: "remove",
            label: t("hosts.remove.action"),
            icon: <TrashIcon />,
            danger: true,
            separator: true,
            onSelect: () => void remove(),
          },
        ]),
  ];

  const about = [
    ...(facts
      ? [
          facts.hostname,
          facts.cpu.model,
          t("hosts.cores", { count: facts.cpu.cores }),
          t("hosts.version", { version: facts.version }),
        ]
      : []),
    ...(facts?.fake ? [t("hosts.fake")] : []),
  ];
  const now = [
    ...(connected && health
      ? [t("hosts.machines", { count: health.machines })]
      : []),
    ...(host.maxMachines
      ? [t("hosts.atMost", { count: host.maxMachines })]
      : []),
    t("hosts.systems", {
      count: host.systems.filter((one) => one.state === "ready").length,
    }),
    ...(state === "lost" && host.since
      ? [t("hosts.lastSeen", { time: dateTime(host.since) })]
      : []),
    ...(host.joinedAt
      ? [
          t("hosts.joined", {
            time: dateTime(host.joinedAt),
            address: host.joinedFrom ?? "",
          }),
        ]
      : []),
  ];
  return (
    <li className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 truncate font-strong">{host.name}</h3>
        <span role="status" className="flex shrink-0 gap-2">
          <StatusBadge
            tone={connected ? "ok" : state === "lost" ? "bad" : "idle"}
          >
            {t(`hosts.state.${state}`)}
          </StatusBadge>
          {!host.enabled && (
            <StatusBadge tone="warn">{t("hosts.paused")}</StatusBadge>
          )}
        </span>
        <span className="ms-auto shrink-0">
          <RowMenuButton
            actions={actions}
            label={t("hosts.actionsOf", { name: host.name })}
          />
        </span>
      </div>
      <div className="flex flex-col gap-1 text-small text-fg-dim">
        {about.length > 0 && <p>{about.join(" | ")}</p>}
        <p>{now.join(" | ")}</p>
      </div>
      <Usage host={host} />
      {connected && host.update && <Update update={host.update} />}
      {facts && <HostChecks facts={facts} />}
      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("hosts.edit")}</DialogTitle>
            <DialogDescription>{t("hosts.editHint")}</DialogDescription>
          </DialogHeader>
          <HostForm host={host} onClose={() => setEditing(false)} />
        </DialogContent>
      </Dialog>
    </li>
  );
}
