import * as React from "react";

/** Covers a pane while files are dragged over it. */
export function DropHint({ children }: { children: React.ReactNode }) {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center border-2 border-dashed border-focus bg-overlay"
    >
      <div className="flex items-center gap-2 rounded-card line-box bg-frame px-3 py-2 text-normal text-fg">
        {children}
      </div>
    </div>
  );
}
