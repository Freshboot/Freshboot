import { useTranslation } from "react-i18next";
import { useLoad } from "@/data/use-load";
import { SiteRow } from "@/network/MachineNetwork";
import { Sites, type Site } from "@/types/network";
import type { Test } from "@/types/tests";
import { onlyIn } from "./site-diff";

/** More than this is for the report, not for one page. */
const MOST = 100;

function List({ title, sites }: { title: string; sites: Site[] }) {
  const { t } = useTranslation();
  if (sites.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h3 className="text-fg-dim">{title}</h3>
      <ul className="flex min-w-0 flex-col">
        {sites.slice(0, MOST).map((site) => (
          <li key={`${site.named}:${site.site}`}>
            <SiteRow site={site} />
          </li>
        ))}
      </ul>
      {sites.length > MOST && (
        <p className="text-small text-fg-dim">
          {t("compare.moreSites", { count: sites.length - MOST })}
        </p>
      )}
    </div>
  );
}

/** The sites the newer test contacts and the older did not, and the reverse. */
export function SiteDiff({ tests }: { tests: [Test, Test] }) {
  const { t } = useTranslation();
  const [older, newer] = [...tests].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  ) as [Test, Test];
  const before = useLoad(`/tests/${older.id}/sites`, Sites);
  const after = useLoad(`/tests/${newer.id}/sites`, Sites);
  const error = before.error ?? after.error;
  const content = () => {
    if (error) return <p className="text-error">{error}</p>;
    if (!before.data || !after.data) return null;
    const empty =
      before.data.sites.length === 0
        ? older
        : after.data.sites.length === 0
          ? newer
          : null;
    if (empty) {
      return (
        <p className="text-fg-dim">
          {t("compare.noSites", { name: empty.name })}
        </p>
      );
    }
    const added = onlyIn(after.data.sites, before.data.sites);
    const gone = onlyIn(before.data.sites, after.data.sites);
    return (
      <>
        {added.length === 0 && (
          <p className="text-fg-dim">{t("compare.noNewSites")}</p>
        )}
        <List
          title={t("compare.newSites", { name: newer.name })}
          sites={added}
        />
        <List
          title={t("compare.goneSites", { name: older.name })}
          sites={gone}
        />
      </>
    );
  };
  return (
    <section className="flex flex-col gap-2" data-slot="site-diff">
      <h2 className="text-normal font-strong">{t("compare.sites")}</h2>
      {content()}
    </section>
  );
}
