import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ListDetailLayout } from "@/components/layouts/layouts";
import { List, ListRow } from "@/components/list";
import { SearchBox } from "@/components/search-box";
import { SubPage } from "@/components/sub-page";
import { useMe } from "@/data/session";
import { useIsMobile } from "@/hooks/use-mobile";
import { navigate } from "@/lib/router";
import { AgentSettings } from "@/settings/AgentSettings";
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
  withItems,
  type SectionId,
} from "@/settings/sections";
import { LimitsSettings } from "@/settings/LimitsSettings";
import { NetworkSettings } from "@/settings/NetworkSettings";
import { ServerSettings } from "@/settings/ServerSettings";
import { SignInSettings } from "@/settings/SignInSettings";
import { SessionsSettings } from "@/settings/SessionsSettings";
import { Page } from "@/shell/Page";
import { GearIcon } from "@/components/icons";

function Detail({
  onBack,
  children,
}: {
  onBack: (() => void) | undefined;
  children: React.ReactNode;
}) {
  const cards = (
    <div className="flex min-w-0 flex-col gap-3 p-3">{children}</div>
  );
  if (!onBack) return cards;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <SubPage onBack={onBack} history={false}>
        {cards}
      </SubPage>
    </div>
  );
}

const itemLabel = (t: TFunction, section: SectionId) =>
  section === "people" ? t("people.person") : t("sso.provider");

/** `item` is the person or the provider in the address. */
const CONTENT: Record<
  SectionId,
  (props: { item: string | null }) => React.ReactNode
> = {
  profile: ProfileSettings,
  password: PasswordSettings,
  sessions: SessionsSettings,
  keys: KeysSettings,
  agents: AgentSettings,
  links: LinksSettings,
  look: LookSettings,
  people: PeopleSettings,
  limits: LimitsSettings,
  network: NetworkSettings,
  "sign-in": SignInSettings,
  server: ServerSettings,
  audit: AuditSettings,
};

export default function SettingsPage({
  section,
  item,
}: {
  section: string | null;
  item: string | null;
}) {
  const { t } = useTranslation();
  const me = useMe();
  const isMobile = useIsMobile();
  const [query, setQuery] = useState("");
  const allowed = sectionsFor(me);
  const chosen = allowed.find(({ id }) => id === section);
  // A section that is not there for this person shows their profile.
  const shown = chosen ?? (isMobile ? undefined : allowed[0]);
  const one = shown && withItems.has(shown.id) ? item : null;
  const Content = shown && CONTENT[shown.id];
  const found = allowed.filter(({ id }) =>
    t(`settings.sections.${id}`).toLowerCase().includes(query.toLowerCase()),
  );

  return (
    <Page
      docs={shown && "docs" in shown ? shown.docs : undefined}
      crumbs={[
        {
          label: t("settings.title"),
          icon: <GearIcon />,
          path: chosen ? "/settings" : undefined,
        },
        ...(shown
          ? [
              {
                label: t(`settings.sections.${shown.id}`),
                path: one ? `/settings/${shown.id}` : undefined,
              },
            ]
          : []),
        ...(one && shown ? [{ label: itemLabel(t, shown.id) }] : []),
      ]}
    >
      <ListDetailLayout
        history={false}
        showDetail={!!chosen}
        onBack={() => navigate(one ? `/settings/${section}` : "/settings")}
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
            <Detail
              // On a phone the layout has a way back already.
              onBack={
                one && !isMobile
                  ? () => navigate(`/settings/${shown.id}`)
                  : undefined
              }
            >
              <Content key={`${shown.id}/${one}`} item={one} />
            </Detail>
          )
        }
      />
    </Page>
  );
}
