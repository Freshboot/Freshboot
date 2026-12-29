import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { ErrorLine } from "@/components/form-row";
import { TrashIcon } from "@/components/icons";
import { List, ListRow, ListRowAction } from "@/components/list";
import { SectionCard } from "@/components/section-card";
import { useConfirm } from "@/components/surface/surface-hooks";
import { useLoad } from "@/data/use-load";
import { send } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { attempt } from "@/settings/save";
import { Session } from "@/types/accounts";
import { pageOf } from "@/types/api";

/** The browser and system, from what a browser says about itself. */
function device(userAgent: string): string | null {
  const browser = /(Edg|OPR|Firefox|Chrome|Safari)\//.exec(userAgent)?.[1];
  const system = /(Windows|Android|iPhone|iPad|Mac OS X|Linux)/.exec(
    userAgent,
  )?.[1];
  const names: Record<string, string> = {
    Edg: "Edge",
    OPR: "Opera",
    "Mac OS X": "macOS",
  };
  const found = [browser, system]
    .filter((part) => part !== undefined)
    .map((part) => names[part] ?? part);
  return found.length ? found.join(" | ") : null;
}

/** Where an account is signed in, with a way to end each one. */
export function SessionList({
  sessions,
  onEnd,
}: {
  sessions: Session[];
  /** Missing shows them only. */
  onEnd?: (session: Session) => void;
}) {
  const { t } = useTranslation();
  return (
    <List
      label={t("settings.sections.sessions")}
      empty={<p className="p-3 text-fg-dim">{t("settings.sessions.none")}</p>}
    >
      {sessions.map((session) => (
        <ListRow
          key={session.id}
          title={device(session.userAgent) ?? t("settings.sessions.unknown")}
          badges={
            session.current && (
              <Badge variant="accent">{t("settings.sessions.this")}</Badge>
            )
          }
          detail={t("settings.sessions.detail", {
            address: session.address,
            time: formatDateTime(session.lastSeenAt),
          })}
          actions={
            onEnd &&
            !session.current && (
              <ListRowAction
                label={t("settings.sessions.end")}
                onClick={() => onEnd(session)}
              >
                <TrashIcon />
              </ListRowAction>
            )
          }
        />
      ))}
    </List>
  );
}

export function SessionsSettings() {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const { data, error, reload } = useLoad(
    "/me/sessions?limit=200",
    pageOf(Session),
  );

  const end = async (session: Session) => {
    const yes = await confirm({
      title: t("settings.sessions.endTitle"),
      description: t("settings.sessions.endHint"),
      confirmLabel: t("settings.sessions.end"),
    });
    if (!yes) return;
    await attempt(
      t,
      () => send("DELETE", `/me/sessions/${session.id}`),
      t("settings.sessions.ended"),
    );
    reload();
  };

  return (
    <SectionCard title={t("settings.sections.sessions")}>
      {error && <ErrorLine>{error}</ErrorLine>}
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data && (
        <SessionList
          sessions={data.items}
          onEnd={(session) => void end(session)}
        />
      )}
    </SectionCard>
  );
}
