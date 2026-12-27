import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useIsMobile } from "@/hooks/use-mobile";
import { isOpen } from "@/lib/machines";
import type { Machine } from "@/types/tests";
import { MachineCard } from "./MachineCard";
import { machineNames } from "./names";
import { arrange, cardWidth, type WallSpace } from "./wall-layout";

/** Width by height, until pictures say more. */
const SHAPES = { desktop: 16 / 10, phone: 9 / 19, tablet: 3 / 4 };

/** What is around a picture: the header, the state and a line of reason. */
const CHROME = 84;
const GAP = 12;
const MIN_CARD = 248;
const MIN_PICTURE = 160;
/** The card of a closed machine, which has no picture. */
const CLOSED = 132;

/** Every machine of a test side by side, as large as the page allows. */
export function Wall({
  machines,
  canChange,
  onFiles,
}: {
  machines: Machine[];
  canChange: boolean;
  onFiles: (machine: Machine, files: File[]) => void;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      const { clientWidth, clientHeight } = element;
      const { paddingLeft, paddingTop } = getComputedStyle(element);
      setSize({
        width: clientWidth - 2 * parseFloat(paddingLeft),
        height: clientHeight - 2 * parseFloat(paddingTop),
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const names = machineNames(machines);
  const places = machines.map((_, at) => at);
  const open = places.filter((at) => isOpen(machines[at]!));
  const closed = places.filter((at) => !isOpen(machines[at]!));
  const shapes = open.map((at) => SHAPES[machines[at]!.system.form]);
  const across = size
    ? Math.max(1, Math.floor((size.width + GAP) / (MIN_CARD + GAP)))
    : 1;
  const space: WallSpace | null = size && {
    width: size.width,
    height: size.height - Math.ceil(closed.length / across) * (CLOSED + GAP),
    gap: GAP,
    chrome: CHROME,
    minCard: MIN_CARD,
    minPicture: MIN_PICTURE,
  };
  const card = (at: number, height?: number, width?: number) => (
    <MachineCard
      key={machines[at]!.id}
      machine={machines[at]!}
      name={names[at]!}
      canChange={canChange}
      onFiles={onFiles}
      width={width}
      height={height}
    />
  );
  const placed =
    space && !isMobile && open.length ? arrange(shapes, space) : null;
  return (
    <div
      ref={box}
      role="group"
      aria-label={t("tests.machines")}
      data-slot="wall"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3"
    >
      {space &&
        (placed
          ? placed.rows.map((row) => (
              <div key={row[0]} className="flex shrink-0 justify-center gap-3">
                {row.map((at) =>
                  card(
                    open[at]!,
                    placed.picture + CHROME,
                    cardWidth(shapes[at]!, placed.picture, space),
                  ),
                )}
              </div>
            ))
          : // One below the other. A phone gets most of the page, not all.
            open.map((machine, at) =>
              card(
                machine,
                CHROME +
                  Math.min(space.width / shapes[at]!, space.height * 0.6),
              ),
            ))}
      {space && closed.length > 0 && (
        <div className="flex shrink-0 flex-wrap justify-center gap-3">
          {closed.map((at) =>
            card(at, undefined, isMobile ? undefined : MIN_CARD),
          )}
        </div>
      )}
    </div>
  );
}
