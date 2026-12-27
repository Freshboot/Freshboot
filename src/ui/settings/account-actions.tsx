import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { RowAction } from "@/components/row-actions";
import { useConfirm } from "@/components/surface/surface-hooks";
import { ask, send } from "@/lib/api";
import { RemovePersonDialog } from "@/settings/RemovePersonDialog";
import { attempt } from "@/settings/save";
import { OneTimeLink, roles, User, type Role } from "@/types/accounts";

/** The whole address, when the server does not know its own. */
export const fullLink = (link: string) =>
  link.startsWith("/") ? window.location.origin + link : link;

/** What an admin can do with the account of somebody else. */
export function useAccountActions({
  onLink,
  onChange,
  onRemoved,
}: {
  onLink: (link: string) => void;
  onChange: () => void;
  onRemoved?: () => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [removing, setRemoving] = useState<User | null>(null);

  const change = async (run: () => Promise<unknown>, done?: string) => {
    await attempt(t, run, done);
    onChange();
  };
  const patch = (user: User, body: { role?: Role; disabled?: boolean }) =>
    change(() => ask("PATCH", `/users/${user.id}`, body, User));
  const asked = async (
    question: { title: string; description?: string; confirmLabel: string },
    route: string,
    done: string,
  ) => {
    if (await confirm(question)) {
      await change(() => send("DELETE", route), done);
    }
  };

  const actions = (user: User): RowAction[] => [
    ...roles
      .filter((role) => role !== user.role)
      .map((role) => ({
        id: role,
        label: t("people.makeRole", { role: t(`roles.name.${role}`) }),
        onSelect: () => void patch(user, { role }),
      })),
    {
      id: "reset",
      separator: true,
      label: t("people.resetLink"),
      onSelect: () =>
        void attempt(
          t,
          async () => {
            const path = `/users/${user.id}/reset-link`;
            const { link } = await ask("POST", path, undefined, OneTimeLink);
            onLink(fullLink(link));
          },
          t("people.linkMade"),
        ),
    },
    ...(user.secondStep
      ? [
          {
            id: "codes",
            label: t("people.resetCodes"),
            onSelect: () =>
              void asked(
                {
                  title: t("people.resetCodesTitle", { name: user.username }),
                  description: t("people.resetCodesHint"),
                  confirmLabel: t("people.resetCodes"),
                },
                `/users/${user.id}/second-step`,
                t("people.codesReset"),
              ),
          },
        ]
      : []),
    {
      id: "sessions",
      label: t("people.signOut"),
      onSelect: () =>
        void asked(
          {
            title: t("people.signOutTitle", { name: user.username }),
            confirmLabel: t("people.signOut"),
          },
          `/users/${user.id}/sessions`,
          t("people.signedOut"),
        ),
    },
    {
      id: "disable",
      label: user.disabled ? t("people.enable") : t("people.disable"),
      onSelect: () => void patch(user, { disabled: !user.disabled }),
    },
    {
      id: "delete",
      label: t("common.delete"),
      danger: true,
      separator: true,
      onSelect: () => setRemoving(user),
    },
  ];
  const dialog = removing && (
    <RemovePersonDialog
      user={removing}
      onClose={() => setRemoving(null)}
      onRemoved={() => {
        setRemoving(null);
        onChange();
        onRemoved?.();
      }}
    />
  );
  return { actions, dialog };
}
