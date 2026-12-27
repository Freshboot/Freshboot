import { useMemo } from "react";
import { encode } from "uqr";
import { cn } from "@/lib/utils";

/** How many empty dots a reader needs around the code. */
const QUIET = 4;

/** An address for the camera of a phone. */
export function QrCode({
  value,
  label,
  className,
}: {
  value: string;
  label: string;
  className?: string;
}) {
  const { size, path } = useMemo(() => {
    const code = encode(value, { border: QUIET });
    const dots = code.data.flatMap((row, y) =>
      row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : [])),
    );
    return { size: code.size, path: dots.join("") };
  }, [value]);
  return (
    <svg
      role="img"
      aria-label={label}
      data-slot="qr-code"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className={cn("aspect-square rounded-card bg-qr text-qr-fg", className)}
    >
      <path d={path} fill="currentColor" />
    </svg>
  );
}
