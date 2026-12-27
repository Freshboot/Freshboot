import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { useDelayedBusy } from "@/components/use-delayed-busy";
import { useSession } from "./use-session";

/** Pictures a second on the wall. */
const FPS = 2;
const WIDTH = 480;

/**
 * A small picture of a machine for the wall, only to look at. It fills what it
 * is in and keeps the machine's shape. Give it the machine's id as key.
 */
export function MachineThumbnail({
  machine,
  name,
  width = WIDTH,
  share,
}: {
  machine: string;
  /** The shared link it is watched with. */
  share?: string;
  name: string;
  /** How wide the picture is, in pixels of the machine's host. */
  width?: number;
}) {
  const { t } = useTranslation();
  const boxRef = useRef<HTMLDivElement>(null);
  const { session, state } = useSession({
    machine,
    share,
    small: { width, fps: FPS },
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

  const old = useDelayedBusy(state.phase !== "live");
  return (
    <div className="relative size-full min-h-0 overflow-hidden">
      <div
        ref={boxRef}
        role="img"
        aria-label={t("screen.watchLabel", { name })}
        data-phase={state.phase}
        className="size-full"
        style={{ opacity: old ? 0.4 : 1 }}
      />
      {old && state.size && (
        <div className="absolute inset-0 flex items-center justify-center">
          <Badge>{t("screen.old")}</Badge>
        </div>
      )}
    </div>
  );
}
