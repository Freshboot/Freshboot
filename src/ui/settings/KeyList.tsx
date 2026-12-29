import { useTranslation } from "react-i18next";
import { TrashIcon } from "@/components/icons";
import { List, ListRow, ListRowAction } from "@/components/list";
import { useConfirm } from "@/components/surface/surface-hooks";
import { send } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { attempt } from "@/settings/save";
import type { ApiKey } from "@/types/accounts";

/** API keys of one person, with a way to delete each one. */
export function KeyList({
  keys,
  onChange,
}: {
  keys: ApiKey[];
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const remove = async (key: ApiKey) => {
    const yes = await confirm({
      title: t("settings.keys.deleteTitle", { name: key.name }),
      description: t("settings.keys.deleteHint"),
      confirmLabel: t("common.delete"),
    });
    if (!yes) return;
    await attempt(
      t,
      () => send("DELETE", `/keys/${key.id}`),
      t("settings.keys.deleted"),
    );
    onChange();
  };
  return (
    <List
      label={t("settings.sections.keys")}
      empty={<p className="p-3 text-fg-dim">{t("settings.keys.none")}</p>}
    >
      {keys.map((key) => (
        <ListRow
          key={key.id}
          title={key.name}
          detail={[
            t(`roles.name.${key.role}`),
            key.expiresAt
              ? t("settings.keys.ends", { date: formatDate(key.expiresAt) })
              : t("settings.keys.never"),
            key.lastUsedAt
              ? t("settings.keys.used", { date: formatDate(key.lastUsedAt) })
              : t("settings.keys.unused"),
          ].join(" | ")}
          actions={
            <ListRowAction
              label={t("settings.keys.delete", { name: key.name })}
              onClick={() => void remove(key)}
            >
              <TrashIcon />
            </ListRowAction>
          }
        />
      ))}
    </List>
  );
}
