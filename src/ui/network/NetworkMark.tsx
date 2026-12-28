import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { BroadcastIcon, ShieldIcon } from "@/components/icons";
import type { Machine } from "@/types/tests";
import { conditionWords, networkLabel } from "./conditions";

/**
 * Small marks for a network that is not as usual, so nobody forgets it: a
 * worse or missing connection, and private addresses the machine can reach.
 */
export function NetworkMark({ machine }: { machine: Machine }) {
  const { t } = useTranslation();
  const label = networkLabel(t, machine.network);
  const open = machine.privateAccess.map(({ address }) => address).join(", ");
  return (
    <>
      {label && (
        <Badge
          variant="warn"
          data-slot="network-mark"
          title={conditionWords(t, machine.network.conditions).join(" | ")}
        >
          <BroadcastIcon />
          {label}
        </Badge>
      )}
      {open && (
        <Badge
          variant="warn"
          title={t("network.privateAccess", { list: open })}
        >
          <ShieldIcon />
          {t("network.privateMark")}
        </Badge>
      )}
    </>
  );
}
