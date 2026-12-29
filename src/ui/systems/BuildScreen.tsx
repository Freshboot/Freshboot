import { useTranslation } from "react-i18next";
import { Pane } from "@/components/pane";
import { useSession, useWatchedScreen } from "@/machine-screen/use-session";

/** What the machine that is being set up shows, to watch only. */
export function BuildScreen({
  host,
  system,
  name,
}: {
  host: string;
  system: string;
  name: string;
}) {
  const { t } = useTranslation();
  const { session, state } = useSession({
    machine: system,
    path: `/ws/v1/hosts/${host}/systems/${system}/screen`,
  });
  const boxRef = useWatchedScreen<HTMLElement>(session);

  return (
    <Pane
      ref={boxRef}
      role="img"
      aria-label={t("build.screen", { name })}
      data-phase={state.phase}
      className="aspect-video w-full shrink-0 overflow-hidden rounded-card"
    />
  );
}
