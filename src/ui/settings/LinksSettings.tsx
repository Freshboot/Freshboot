import { useTranslation } from "react-i18next";
import { ErrorLine } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { useCan } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ShareLinks } from "@/share/links";
import { pageOf } from "@/types/api";
import { Share } from "@/types/share";

/** Your shared links, and those of everyone for an admin. */
export function LinksSettings() {
  const { t } = useTranslation();
  const admin = useCan("admin");
  const { data, error, reload } = useLoad(
    `/shares?limit=200${admin ? "&all=true" : ""}`,
    pageOf(Share),
  );
  const title = t("settings.sections.links");
  return (
    <SectionCard title={title}>
      {error && <ErrorLine>{error}</ErrorLine>}
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data && (
        <ShareLinks
          named
          label={title}
          links={data.items}
          empty={<p className="p-3 text-fg-dim">{t("share.none")}</p>}
          onChange={reload}
        />
      )}
    </SectionCard>
  );
}
