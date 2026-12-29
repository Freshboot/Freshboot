import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AddButton, IconButton } from "@/components/button";
import { XIcon } from "@/components/icons";
import { SectionCard } from "@/components/section-card";
import { useLoad } from "@/data/use-load";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { formatDateTime } from "@/lib/format";
import { HostJoin, pageOf, type Host } from "@/types/api";
import { ADD_HOST } from "./add-host";
import { HostRow } from "./HostRow";

const Joins = pageOf(HostJoin);

/** The servers that run machines, and those that may join. */
export function HostsCard({ hosts }: { hosts: Host[] }) {
  const { t } = useTranslation();
  const joins = useLoad("/host-joins?limit=200", Joins, [
    "host.changed",
    "host.removed",
  ]);
  const open = (joins.data?.items ?? []).filter(
    ({ id }) => !hosts.some((host) => host.id === id),
  );
  const cancel = async (join: HostJoin) => {
    try {
      await send("DELETE", `/host-joins/${join.id}`);
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    joins.reload();
  };
  return (
    <SectionCard
      title={t("hosts.title")}
      help={{ core: "extraHosts" }}
      className="shrink-0"
      actions={
        <AddButton label={t("hosts.add")} onClick={() => navigate(ADD_HOST)} />
      }
    >
      {hosts.length === 0 && open.length === 0 && (
        <p className="text-fg-dim">{t("hosts.noneHint")}</p>
      )}
      <ul className="flex flex-col gap-4">
        {hosts.map((host) => (
          <HostRow key={host.id} host={host} />
        ))}
        {open.map((join) => (
          <li key={join.id} className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <h3 className="truncate font-strong">{join.name}</h3>
              <p className="text-small text-fg-dim">
                {t("hosts.join.open", { time: formatDateTime(join.expiresAt) })}
              </p>
            </div>
            <IconButton
              label={t("hosts.join.cancel", { name: join.name })}
              onClick={() => void cancel(join)}
            >
              <XIcon />
            </IconButton>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}
