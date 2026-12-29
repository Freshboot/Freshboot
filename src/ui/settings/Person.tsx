import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { z } from "zod";
import { Badge } from "@/components/badge";
import { Facts } from "@/components/facts";
import { ErrorLine } from "@/components/form-row";
import { RowMenuButton } from "@/components/row-actions";
import { SectionCard } from "@/components/section-card";
import { useMe } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { navigate } from "@/lib/router";
import { formatDateTime } from "@/lib/format";
import { useAccountActions } from "@/settings/account-actions";
import { KeyList } from "@/settings/KeyList";
import { SsoAccounts } from "@/settings/LinkedAccountsCard";
import { SessionList } from "@/settings/SessionsSettings";
import { ShareLinks } from "@/share/links";
import { ApiKey, Session, User } from "@/types/accounts";
import { pageOf } from "@/types/api";
import { Share } from "@/types/share";
import { SsoAccount } from "@/types/sso";

/** A card with one list of the person. */
function Loaded<T extends z.ZodType>({
  title,
  path,
  type,
  children,
}: {
  title: string;
  path: string;
  type: T;
  children: (data: z.output<T>, reload: () => void) => ReactNode;
}) {
  const { t } = useTranslation();
  const { data, error, reload } = useLoad(path, type, ["user.changed"]);
  return (
    <SectionCard title={title}>
      {error && <ErrorLine>{error}</ErrorLine>}
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data && children(data, reload)}
    </SectionCard>
  );
}

/** Everything an admin can see and do about one account. */
export function Person({
  id,
  onLink,
}: {
  id: string;
  onLink: (link: string) => void;
}) {
  const { t } = useTranslation();
  const me = useMe();
  const { data, error, reload } = useLoad(`/users/${id}`, User, [
    "user.changed",
  ]);
  const { actions, dialog } = useAccountActions({
    onLink,
    onChange: reload,
    onRemoved: () => navigate("/settings/people", { replace: true }),
  });
  if (error) return <ErrorLine>{error}</ErrorLine>;
  if (!data) return <p role="status">{t("common.loading")}</p>;
  const time = (at: string | null) =>
    at ? formatDateTime(at) : t("people.neverSignedIn");
  return (
    <>
      <SectionCard
        title={data.username}
        actions={
          <>
            {data.disabled && (
              <Badge variant="warn">{t("people.disabled")}</Badge>
            )}
            {data.id !== me.user.id && (
              <RowMenuButton
                actions={actions(data)}
                label={t("people.actionsOf", { name: data.username })}
              />
            )}
          </>
        }
      >
        <Facts
          className="-m-3"
          facts={[
            { label: t("people.role"), value: t(`roles.name.${data.role}`) },
            {
              label: t("auth.email"),
              value: data.email ?? t("people.noEmail"),
            },
            {
              label: t("auth.password"),
              value: t(data.password ? "people.on" : "people.off"),
            },
            {
              label: t("secondStep.name"),
              value: t(data.secondStep ? "people.on" : "people.off"),
            },
            { label: t("people.lastSeen"), value: time(data.lastSeenAt) },
            { label: t("people.lastSignIn"), value: time(data.lastSignInAt) },
            { label: t("people.since"), value: formatDateTime(data.createdAt) },
          ]}
        />
      </SectionCard>
      <Loaded
        title={t("sso.accounts")}
        path={`/users/${id}/sso`}
        type={pageOf(SsoAccount)}
      >
        {({ items }, reload) => (
          <SsoAccounts
            path={`/users/${id}`}
            accounts={items}
            onChange={reload}
          />
        )}
      </Loaded>
      <Loaded
        title={t("settings.sections.sessions")}
        path={`/users/${id}/sessions?limit=200`}
        type={pageOf(Session)}
      >
        {({ items }) => <SessionList sessions={items} />}
      </Loaded>
      <Loaded
        title={t("settings.sections.keys")}
        path={`/keys?limit=200&user=${id}`}
        type={pageOf(ApiKey)}
      >
        {({ items }, reload) => <KeyList keys={items} onChange={reload} />}
      </Loaded>
      <Loaded
        title={t("settings.sections.links")}
        path={`/shares?limit=200&by=${id}`}
        type={pageOf(Share)}
      >
        {({ items }, reload) => (
          <ShareLinks
            named
            label={t("settings.sections.links")}
            links={items}
            empty={<p className="p-3 text-fg-dim">{t("share.none")}</p>}
            onChange={reload}
          />
        )}
      </Loaded>
      {dialog}
    </>
  );
}
