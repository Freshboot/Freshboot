import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { BarMenuFacts } from "@/components/bar-menu";
import { Card } from "@/components/card";
import type { ScreenSession, ScreenStats as Stats } from "./session";

const EVERY_MS = 1000;

/** The numbers behind the picture. Tests read them from the attributes. */
export function ScreenStats({ session }: { session: ScreenSession }) {
  const { t } = useTranslation();
  const [stats, setStats] = useState<Stats | null>(null);
  useEffect(() => {
    session.stats();
    const timer = setInterval(() => setStats(session.stats()), EVERY_MS);
    return () => clearInterval(timer);
  }, [session]);
  if (!stats) return null;
  const { mode, fps, kbps, delayMs, drawMs, sound } = stats;
  const ms = (value: number) => `${Math.round(value)} ms`;
  return (
    <div className="pointer-events-none absolute end-0 top-0 z-20 p-2">
      <Card
        flush
        data-stats=""
        data-mode={mode ?? ""}
        data-fps={fps.toFixed(1)}
        data-delay={delayMs?.toFixed(1)}
        data-draw={drawMs.toFixed(1)}
        data-kbps={kbps.toFixed(0)}
        data-gaps={sound?.gaps}
        data-peak={sound?.peak.toFixed(3)}
      >
        <BarMenuFacts
          facts={[
            {
              label: t("screen.number.mode"),
              value: mode && t(`screen.number.${mode}`),
            },
            { label: t("screen.number.fps"), value: Math.round(fps) },
            {
              label: t("screen.number.delay"),
              value: delayMs === null ? "" : ms(delayMs),
            },
            { label: t("screen.number.draw"), value: ms(drawMs) },
            {
              label: t("screen.number.bandwidth"),
              value: `${(kbps / 1000).toFixed(1)} Mbit/s`,
            },
            ...(sound
              ? [
                  {
                    label: t("screen.number.sound"),
                    value: ms(sound.bufferedMs),
                  },
                ]
              : []),
          ]}
        />
      </Card>
    </div>
  );
}
