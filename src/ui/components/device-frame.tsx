import type { ReactNode } from "react";

/**
 * The body of a phone or tablet around its screen. It takes the largest size
 * that fits and keeps the shape of the screen. `buttons` sit below it.
 */
export function DeviceFrame({
  width,
  height,
  buttons,
  children,
}: {
  /** The size of the screen in the frame. Only its shape matters. */
  width: number;
  height: number;
  buttons?: ReactNode;
  children: ReactNode;
}) {
  const shape = width / height;
  const edge = "2 * var(--fb-space-2) + 2 * var(--fb-line-width)";
  return (
    <div
      data-slot="device-frame"
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center gap-2 p-2"
    >
      <div
        className="flex min-h-0 w-full flex-1 items-center justify-center"
        style={{ containerType: "size" }}
      >
        <div
          className="flex rounded-card line-box bg-frame p-2"
          style={{
            width: `min(100cqw, (100cqh - ${edge}) * ${shape} + ${edge})`,
          }}
        >
          <div
            className="relative flex min-w-0 flex-1 overflow-hidden"
            style={{ aspectRatio: `${width} / ${height}` }}
          >
            {children}
          </div>
        </div>
      </div>
      {buttons && (
        <div className="flex max-w-full shrink-0 items-center">{buttons}</div>
      )}
    </div>
  );
}
