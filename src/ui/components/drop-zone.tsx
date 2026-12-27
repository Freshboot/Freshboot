import { useState, type DragEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const hasFiles = (event: DragEvent) =>
  event.dataTransfer.types.includes("Files");

/**
 * Takes files dropped on it and shows it would while they hover. Boxed is a
 * place of its own, otherwise it only wraps what is inside. Dropping is never
 * the only way: give a button that picks files too.
 */
export function DropZone({
  onFiles,
  boxed = false,
  className,
  children,
}: {
  /** Missing takes nothing. */
  onFiles?: (files: File[]) => void;
  boxed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [over, setOver] = useState(false);
  return (
    <div
      data-slot="drop-zone"
      data-over={over || undefined}
      className={cn(
        boxed && "rounded-card line-box bg-content",
        "data-over:bg-selected data-over:text-selected-fg",
        className,
      )}
      onDragOver={(event) => {
        if (!onFiles || !hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setOver(true);
      }}
      onDragLeave={(event) => {
        const to = event.relatedTarget as Node | null;
        if (!event.currentTarget.contains(to)) setOver(false);
      }}
      onDrop={(event) => {
        setOver(false);
        if (!onFiles || !hasFiles(event)) return;
        event.preventDefault();
        // A zone inside another takes it alone.
        event.stopPropagation();
        onFiles([...event.dataTransfer.files]);
      }}
    >
      {children}
    </div>
  );
}
