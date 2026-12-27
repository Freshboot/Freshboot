import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ListDetailLayout } from "@/components/layouts/layouts";
import { List, ListRow } from "@/components/list";
import { SearchBox } from "@/components/search-box";
import { useMe } from "@/data/session";
import { useIsMobile } from "@/hooks/use-mobile";
import { navigate } from "@/lib/router";
import { AuditSettings } from "@/settings/AuditSettings";
import { KeysSettings } from "@/settings/KeysSettings";
import { LinksSettings } from "@/settings/LinksSettings";
import { LookSettings } from "@/settings/LookSettings";
import { PasswordSettings } from "@/settings/PasswordSettings";
import { PeopleSettings } from "@/settings/PeopleSettings";
import { ProfileSettings } from "@/settings/ProfileSettings";
import {
  sectionGroups,
  sectionsFor,
  type SectionId,
} from "@/settings/sections";
import {
  LimitsSettings,
  NetworkSettings,
  ServerSettings,
} from "@/settings/ServerSettings";
import { SessionsSettings } from "@/settings/SessionsSettings";
import { Page } from "@/shell/Page";
import { GearIcon } from "@/components/icons";

const CONTENT: Record<SectionId, () => React.ReactNode> = {
  profile: ProfileSettings,
  password: PasswordSettings,
  sessions: SessionsSettings,
  keys: KeysSettings,
  links: LinksSettings,
  look: LookSettings,
  people: PeopleSettings,
  limits: LimitsSettings,
  network: NetworkSettings,
  server: ServerSettings,
  audit: AuditSettings,
};

export default function SettingsPage({ section }: { section: string | null }) {
  const { t } = useTranslation();
  const me = useMe();
  const isMobile = useIsMobile();
  const [query, setQuery] = useState("");
  const allowed = sectionsFor(me);
  const chosen = allowed.find(({ id }) => id === section);
  // A section that is not there for this person shows their profile.
  const shown = chosen ?? (isMobile ? undefined : allowed[0]);
  const Content = shown && CONTENT[shown.id];
  const found = allowed.filter(({ id }) =>
    t(`settings.sections.${id}`).toLowerCase().includes(query.toLowerCase()),
  );

  return (
    <Page
      crumbs={[
        {
          label: t("settings.title"),
          icon: <GearIcon />,
          path: chosen ? "/settings" : undefined,
        },
        ...(shown ? [{ label: t(`settings.sections.${shown.id}`) }] : []),
      ]}
    >
      <ListDetailLayout
        history={false}
        showDetail={!!chosen}
        onBack={() => navigate("/settings")}
        listHeader={
          <SearchBox
            value={query}
            onChange={setQuery}
            label={t("settings.search")}
            placeholder={t("settings.search")}
          />
        }
        list={sectionGroups.map((group) => {
          const rows = found.filter((item) => item.group === group);
          if (!rows.length) return null;
          return (
            <div key={group}>
              <p className="px-3 pt-2 pb-1 text-small text-fg-dim">
                {t(`settings.groups.${group}`)}
              </p>
              <List fill label={t(`settings.groups.${group}`)}>
                {rows.map(({ id, icon: Icon }) => (
                  <ListRow
                    key={id}
                    navigation
                    icon={<Icon />}
                    title={t(`settings.sections.${id}`)}
                    selected={shown?.id === id}
                    onSelect={() => navigate(`/settings/${id}`)}
                  />
                ))}
              </List>
            </div>
          );
        })}
        detail={
          Content && (
            <div className="flex min-w-0 flex-col gap-3 p-3">
              <Content key={shown.id} />
            </div>
          )
        }
      />
    </Page>
  );
}
