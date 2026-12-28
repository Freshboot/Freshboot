import type { ReactNode } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "@/components/icons";

/** A row that opens what is below it, in a list where rows are all on one level. */
export function FoldRow({
  open,
  depth = 0,
  onToggle,
  children,
  end,
}: {
  open: boolean;
  depth?: number;
  onToggle: () => void;
  children: ReactNode;
  end: string;
}) {
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="flex min-h-row w-full min-w-0 items-center gap-2 px-3 text-start hover:bg-hover focus-visible:bg-hover pointer-coarse:min-h-touch"
    >
      <Indent depth={depth} />
      <Chevron className="size-icon shrink-0 text-fg-dim" />
      {children}
      <span className="shrink-0 text-small text-fg-dim">{end}</span>
    </button>
  );
}

/** The space before a row that is inside others. */
export function Indent({ depth }: { depth: number }) {
  return Array.from({ length: Math.min(depth, 6) }, (_, at) => (
    <span key={at} aria-hidden className="w-3 shrink-0" />
  ));
}
