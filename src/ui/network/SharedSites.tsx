import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/empty-state";
import { useLoad } from "@/data/use-load";
import { Sites } from "@/types/network";
import { SiteRow } from "./MachineNetwork";
import { VirtualList } from "./VirtualList";

/** The sites of a machine, as a shared link shows them. */
export function SharedSites({
  share,
  machine,
}: {
  share: string;
  machine: string;
}) {
  const { t } = useTranslation();
  const { data, error } = useLoad(
    `/shared/${share}/machines/${machine}/sites`,
    Sites,
  );
  if (error) return <p className="p-3 text-error">{error}</p>;
  return (
    <VirtualList
      label={t("network.sites")}
      header={
        <p className="p-3 text-small text-fg-dim">{t("network.unseen")}</p>
      }
      rows={(data?.sites ?? []).map((site) => ({
        key: `${site.named}:${site.site}`,
        content: () => <SiteRow site={site} />,
      }))}
      empty={data && <EmptyState title={t("network.empty")} />}
    />
  );
}
