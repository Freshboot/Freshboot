import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { ShareAndroidIcon, TrashIcon } from "@/components/icons";
import { List, ListRow, ListRowAction } from "@/components/list";
import { useConfirm } from "@/components/surface/surface-hooks";
import { send } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { attempt } from "@/settings/save";
import type { Share } from "@/types/share";

const allows = (t: TFunction, { terms }: Share) =>
  terms.kind === "live"
    ? t(terms.control ? "share.allows.control" : "share.allows.watch")
    : t(`share.allows.${terms.kind}`);

/** Links that were made, what they allow and a way to end each one. */
export function ShareLinks({
  links,
  label,
  named = false,
  empty,
  onChange,
}: {
  links: Share[];
  label: string;
  /** Says what each one shares and who made it. */
  named?: boolean;
  empty?: React.ReactNode;
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const end = async (share: Share) => {
    const yes = await confirm({
      title: t("share.endTitle"),
      description: t(
        share.terms.kind === "fresh" ? "share.endHintFresh" : "share.endHint",
      ),
      confirmLabel: t("share.end"),
    });
    if (!yes) return;
    await attempt(
      t,
      () => send("DELETE", `/shares/${share.id}`),
      t("share.ended"),
    );
    onChange();
  };
  return (
    <List label={label} empty={empty}>
      {links.map((share) => (
        <ListRow
          key={share.id}
          icon={<ShareAndroidIcon />}
          title={named ? share.name : allows(t, share)}
          badges={
            <>
              {!share.works && (
                <Badge variant="warn">{t("share.stopped")}</Badge>
              )}
              {share.password && <Badge>{t("auth.password")}</Badge>}
            </>
          }
          detail={[
            ...(named ? [allows(t, share)] : []),
            ...(named && share.by ? [share.by.name] : []),
            t("share.ends", { time: formatDateTime(share.expiresAt) }),
            // The dialog has no room for the time.
            ...(share.lastUsedAt
              ? [
                  named
                    ? t("share.used", {
                        time: formatDateTime(share.lastUsedAt),
                      })
                    : t("share.wasUsed"),
                ]
              : named
                ? [t("share.unused")]
                : []),
          ].join(" | ")}
          actions={
            <ListRowAction
              label={t("share.endNamed", {
                name: named ? share.name : allows(t, share),
              })}
              onClick={() => void end(share)}
            >
              <TrashIcon />
            </ListRowAction>
          }
        />
      ))}
    </List>
  );
}
