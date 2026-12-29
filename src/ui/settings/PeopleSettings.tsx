import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { Button } from "@/components/button";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { TrashIcon } from "@/components/icons";
import { List, ListRow, ListRowAction } from "@/components/list";
import { SecretDialog } from "@/components/secret-dialog";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { Table } from "@/components/table";
import { useMe } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask, send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { formatDate, formatDateTime } from "@/lib/format";
import { fullLink, useAccountActions } from "@/settings/account-actions";
import { Person } from "@/settings/Person";
import { attempt } from "@/settings/save";
import {
  CreatedInvite,
  Invite,
  roles,
  User,
  type Role,
} from "@/types/accounts";
import { pageOf } from "@/types/api";

function Accounts({ onLink }: { onLink: (link: string) => void }) {
  const { t } = useTranslation();
  const me = useMe();
  const { data, error, reload } = useLoad("/users?limit=200", pageOf(User), [
    "user.changed",
    "user.deleted",
  ]);
  const { actions, dialog } = useAccountActions({ onLink, onChange: reload });

  return (
    <SectionCard title={t("people.accounts")}>
      {error && <ErrorLine>{error}</ErrorLine>}
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data && (
        <Table
          label={t("people.accounts")}
          rows={data.items}
          rowKey={(user) => user.id}
          openOnClick
          onRowOpen={(user) => navigate(`/settings/people/${user.id}`)}
          columns={[
            {
              id: "name",
              header: t("auth.username"),
              cell: (user) => (
                <span className="flex items-center gap-2">
                  <span className="truncate">{user.username}</span>
                  {user.disabled && (
                    <Badge variant="warn">{t("people.disabled")}</Badge>
                  )}
                </span>
              ),
              sortValue: (user) => user.username,
              fill: true,
            },
            {
              id: "role",
              header: t("people.role"),
              cell: (user) => t(`roles.name.${user.role}`),
              sortValue: (user) => user.role,
              width: 100,
            },
            {
              id: "secondStep",
              header: t("secondStep.name"),
              cell: (user) => t(user.secondStep ? "people.on" : "people.off"),
              sortValue: (user) => Number(user.secondStep),
              dim: true,
              width: 140,
            },
            {
              id: "lastSeen",
              header: t("people.lastSeen"),
              cell: (user) =>
                user.lastSeenAt
                  ? formatDateTime(user.lastSeenAt)
                  : t("people.neverSignedIn"),
              sortValue: (user) => user.lastSeenAt,
              dim: true,
              width: 180,
            },
          ]}
          rowActions={(user) => [
            {
              id: "open",
              label: t("people.open"),
              onSelect: () => navigate(`/settings/people/${user.id}`),
            },
            ...(user.id === me.user.id ? [] : actions(user)),
          ]}
        />
      )}
      {dialog}
    </SectionCard>
  );
}

function Invites({ onLink }: { onLink: (link: string) => void }) {
  const { t } = useTranslation();
  const roleOptions = roles.map((value) => ({
    value,
    label: t(`roles.name.${value}`),
  }));
  const { data, error, reload } = useLoad(
    "/invites?limit=200",
    pageOf(Invite),
    ["user.changed"],
  );
  const [role, setRole] = useState<Role>("member");
  const [days, setDays] = useState("7");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      const made = await ask(
        "POST",
        "/invites",
        { role, expiresInDays: Number(days) },
        CreatedInvite,
      );
      onLink(fullLink(made.link));
      reload();
    } catch (problem) {
      setFailed(errorText(t, problem));
    }
    setBusy(false);
  };

  const remove = async (invite: Invite) => {
    await attempt(
      t,
      () => send("DELETE", `/invites/${invite.id}`),
      t("people.inviteDeleted"),
    );
    reload();
  };

  return (
    <SectionCard title={t("people.invite")}>
      <form className="flex flex-col gap-3" onSubmit={create}>
        <FormRow label={t("people.role")} hint={t(`roles.hint.${role}`)}>
          <Select
            value={role}
            onValueChange={(value) => setRole(value as Role)}
            options={roleOptions}
          />
        </FormRow>
        <FormRow label={t("people.days")}>
          <Select
            value={days}
            onValueChange={setDays}
            options={["1", "7", "30"].map((value) => ({
              value,
              label: t("people.forDays", { count: Number(value) }),
            }))}
          />
        </FormRow>
        {failed && <ErrorLine>{failed}</ErrorLine>}
        <FormActions>
          <Button type="submit" variant="primary" busy={busy}>
            {t("people.createInvite")}
          </Button>
        </FormActions>
      </form>
      {error && <ErrorLine>{error}</ErrorLine>}
      {data && data.items.length > 0 && (
        <List label={t("people.openInvites")}>
          {data.items.map((invite) => {
            const name = t("people.inviteName", {
              role: t(`roles.name.${invite.role}`),
            });
            return (
              <ListRow
                key={invite.id}
                title={name}
                detail={t("people.inviteEnds", {
                  date: formatDate(invite.expiresAt),
                })}
                actions={
                  <ListRowAction
                    label={t("people.deleteInvite")}
                    onClick={() => void remove(invite)}
                  >
                    <TrashIcon />
                  </ListRowAction>
                }
              />
            );
          })}
        </List>
      )}
    </SectionCard>
  );
}

/** Everyone, or one person when the address names one. */
export function PeopleSettings({ item }: { item: string | null }) {
  const { t } = useTranslation();
  const [link, setLink] = useState<string | null>(null);
  return (
    <>
      {item === null ? (
        <>
          <Invites onLink={setLink} />
          <Accounts onLink={setLink} />
        </>
      ) : (
        <Person id={item} onLink={setLink} />
      )}
      <SecretDialog
        title={t("people.linkTitle")}
        hint={t("people.linkHint")}
        value={link}
        onClose={() => setLink(null)}
      />
    </>
  );
}
