import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useConfirm } from "@/components/surface/surface-hooks";
import { useMe } from "@/data/session";
import { send } from "@/lib/api";
import { navigate } from "@/lib/router";
import { attempt } from "@/settings/save";
import type { App, Build } from "@/types/apps";

/** Members change what is theirs, admins change all. */
export function useCanChange() {
  const { user, role } = useMe();
  return ({ owner }: Pick<App, "owner">) =>
    role === "admin" || (role === "member" && owner?.id === user.id);
}

export const newTestPath = (build: string) => `/tests/new?build=${build}`;

/** Deletes an app after asking. True when it is gone. */
export function useDeleteApp() {
  const { t } = useTranslation();
  const confirm = useConfirm();
  return async (app: App) => {
    const yes = await confirm({
      title: t("apps.deleteTitle", { name: app.name }),
      description: t("apps.deleteHint"),
      confirmLabel: t("common.delete"),
    });
    if (!yes) return false;
    const done = await attempt(
      t,
      () => send("DELETE", `/apps/${app.id}`),
      t("apps.deleted"),
    );
    if (done) navigate("/apps");
    return done;
  };
}

/** What a build is called: its version, or its number. */
export const buildLabel = (
  t: TFunction,
  { version, number }: Pick<Build, "version" | "number">,
) => version ?? t("apps.buildNumber", { number });
