import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Pane } from "@/components/pane";
import { useSession } from "@/machine-screen/use-session";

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
  const boxRef = useRef<HTMLElement>(null);
  const { session, state } = useSession({
    machine: system,
    path: `/ws/v1/hosts/${host}/systems/${system}/screen`,
  });

  useEffect(() => {
    const box = boxRef.current;
    const { canvas } = session.painter;
    if (!box) return;
    canvas.style.cssText = "";
    canvas.style.width = canvas.style.height = "100%";
    canvas.style.objectFit = "contain";
    box.append(canvas);
    const seen = new IntersectionObserver(([entry]) => {
      session.setVisible(entry?.isIntersecting ?? true);
    });
    seen.observe(box);
    return () => {
      seen.disconnect();
      canvas.remove();
    };
  }, [session]);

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
