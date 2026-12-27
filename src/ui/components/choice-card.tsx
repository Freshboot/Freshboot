import { useId, type ReactNode } from "react";
import { CheckboxMark } from "@/components/checkbox";
import { cn } from "@/lib/utils";

/**
 * One of several things to choose, as a card that is a checkbox. A reason
 * instead of `detail` says why it can't be chosen; it can still be reached and
 * read. Put a few of them in a grid, never inside a card.
 */
export function ChoiceCard({
  icon,
  title,
  detail,
  reason,
  checked,
  onChange,
}: {
  icon: ReactNode;
  title: string;
  detail?: string;
  reason?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  const off = reason !== undefined;
  const more = reason ?? detail;
  return (
    <button
      type="button"
      role="checkbox"
      data-slot="choice-card"
      aria-checked={checked && !off}
      aria-disabled={off || undefined}
      aria-labelledby={`${id}-title`}
      aria-describedby={more ? `${id}-more` : undefined}
      onClick={() => !off && onChange(!checked)}
      className={cn(
        "flex min-w-0 items-center gap-3 rounded-card line-box bg-frame p-3 text-start text-normal text-fg outline-none focus-visible:border-focus",
        off
          ? "cursor-not-allowed text-fg-dim"
          : "cursor-pointer hover:bg-hover aria-checked:border-accent",
      )}
    >
      <span className={cn("flex shrink-0", off && "opacity-50")}>{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span id={`${id}-title`} className="truncate font-strong">
          {title}
        </span>
        {more && (
          <span
            id={`${id}-more`}
            title={more}
            className="line-clamp-2 text-small text-fg-dim"
          >
            {more}
          </span>
        )}
      </span>
      {!off && <CheckboxMark checked={checked} />}
    </button>
  );
}
