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
import { useConfirm } from "@/components/surface/surface-hooks";
import { Table } from "@/components/table";
import { useMe } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask, send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { date, dateTime } from "@/lib/time";
import { attempt } from "@/settings/save";
import {
  CreatedInvite,
  Invite,
  OneTimeLink,
  roles,
  User,
  type Role,
} from "@/types/accounts";
import { pageOf } from "@/types/api";

/** The whole address, when the server does not know its own. */
const fullLink = (link: string) =>
  link.startsWith("/") ? window.location.origin + link : link;

function Accounts({ onLink }: { onLink: (link: string) => void }) {
  const { t } = useTranslation();
  const me = useMe();
  const confirm = useConfirm();
  const { data, error, reload } = useLoad("/users?limit=200", pageOf(User), [
    "user.changed",
    "user.deleted",
  ]);

  const change = async (run: () => Promise<unknown>, done?: string) => {
    await attempt(t, run, done);
    reload();
  };
  const patch = (user: User, body: { role?: Role; disabled?: boolean }) =>
    change(() => ask("PATCH", `/users/${user.id}`, body, User));

  const resetLink = async (user: User) => {
    await attempt(
      t,
      async () => {
        const { link } = await ask(
          "POST",
          `/users/${user.id}/reset-link`,
          undefined,
          OneTimeLink,
        );
        onLink(fullLink(link));
      },
      t("people.linkMade"),
    );
  };

  const remove = async (user: User) => {
    const yes = await confirm({
      title: t("people.deleteTitle", { name: user.username }),
      description: t("people.deleteHint"),
      confirmLabel: t("common.delete"),
    });
    if (!yes) return;
    await change(
      () => send("DELETE", `/users/${user.id}`),
      t("people.deleted"),
    );
  };

  const signOutEverywhere = async (user: User) => {
    const yes = await confirm({
      title: t("people.signOutTitle", { name: user.username }),
      confirmLabel: t("people.signOut"),
    });
    if (!yes) return;
    await change(
      () => send("DELETE", `/users/${user.id}/sessions`),
      t("people.signedOut"),
    );
  };

  return (
    <SectionCard title={t("people.accounts")}>
      {error && <ErrorLine>{error}</ErrorLine>}
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data && (
        <Table
          label={t("people.accounts")}
          rows={data.items}
          rowKey={(user) => user.id}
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
            },
            {
              id: "email",
              header: t("auth.email"),
              cell: (user) => user.email ?? "",
              sortValue: (user) => user.email,
              dim: true,
            },
            {
              id: "lastSignIn",
              header: t("people.lastSignIn"),
              cell: (user) =>
                user.lastSignInAt
                  ? dateTime(user.lastSignInAt)
                  : t("people.neverSignedIn"),
              sortValue: (user) => user.lastSignInAt,
              dim: true,
            },
          ]}
          rowActions={(user) =>
            user.id === me.user.id
              ? []
              : [
                  ...roles
                    .filter((role) => role !== user.role)
                    .map((role) => ({
                      id: role,
                      label: t("people.makeRole", {
                        role: t(`roles.name.${role}`),
                      }),
                      onSelect: () => void patch(user, { role }),
                    })),
                  {
                    id: "reset",
                    separator: true,
                    label: t("people.resetLink"),
                    onSelect: () => void resetLink(user),
                  },
                  {
                    id: "sessions",
                    label: t("people.signOut"),
                    onSelect: () => void signOutEverywhere(user),
                  },
                  {
                    id: "disable",
                    label: user.disabled
                      ? t("people.enable")
                      : t("people.disable"),
                    onSelect: () =>
                      void patch(user, { disabled: !user.disabled }),
                  },
                  {
                    id: "delete",
                    label: t("common.delete"),
                    danger: true,
                    separator: true,
                    onSelect: () => void remove(user),
                  },
                ]
          }
        />
      )}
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
                  date: date(invite.expiresAt),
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

export function PeopleSettings() {
  const { t } = useTranslation();
  const [link, setLink] = useState<string | null>(null);
  return (
    <>
      <Invites onLink={setLink} />
      <Accounts onLink={setLink} />
      <SecretDialog
        title={t("people.linkTitle")}
        hint={t("people.linkHint")}
        value={link}
        onClose={() => setLink(null)}
      />
    </>
  );
}
