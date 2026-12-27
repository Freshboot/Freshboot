import type { ComponentType } from "react";
import { cn } from "@/lib/utils";

/**
 * Nothing to show yet. One line saying so, a hint and the one action that
 * fills it.
 */
export function EmptyState({
  icon: Icon,
  title,
  hint,
  action,
  className,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: string;
  /** A second, quieter line. */
  hint?: string;
  /** The one main action, like Add app. */
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="empty-state"
      className={cn(
        "flex flex-col items-center justify-center gap-2 p-6 text-center",
        className,
      )}
    >
      {Icon && <Icon className="size-icon shrink-0 text-fg-dim" />}
      <span className="text-normal text-fg">{title}</span>
      {hint && (
        <span className="max-w-form-width text-normal text-fg-dim">{hint}</span>
      )}
      {action}
    </div>
  );
}
