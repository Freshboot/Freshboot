import * as React from "react";
import { ChevronDownIcon, ChevronRightIcon } from "@/components/icons";
import { cn } from "@/lib/utils";

interface TreeItem {
  id: string;
  name: string;
  /** A small second line. */
  detail?: string;
  icon?: React.ReactNode;
  /** A state mark at the end. It needs its own name for screen readers. */
  end?: React.ReactNode;
}

export interface TreeGroup {
  id: string;
  name: string;
  items: TreeItem[];
}

const ROW =
  "flex w-full min-w-0 cursor-default select-none items-center gap-2 text-normal pointer-coarse:min-h-touch";

/**
 * Groups with rows under them, like tests and their machines. One Tab stop:
 * arrows, Home and End move, left and right close and open a group.
 */
export function Tree({
  label,
  groups,
  selectedGroup,
  selectedItem,
  onOpenGroup,
  onOpenItem,
}: {
  label: string;
  groups: TreeGroup[];
  selectedGroup?: string | null;
  selectedItem?: string | null;
  onOpenGroup: (group: string) => void;
  onOpenItem: (group: string, item: string) => void;
}) {
  const [closed, setClosed] = React.useState<ReadonlySet<string>>(new Set());
  const [focus, setFocus] = React.useState<string | null>(null);
  const root = React.useRef<HTMLDivElement>(null);

  const visible = groups.flatMap((group) => [
    group.id,
    ...(closed.has(group.id)
      ? []
      : group.items.map((item) => `${group.id}/${item.id}`)),
  ]);
  const wanted =
    focus ??
    (selectedGroup && selectedItem
      ? `${selectedGroup}/${selectedItem}`
      : selectedGroup);
  const stop = wanted && visible.includes(wanted) ? wanted : visible[0];

  const moveTo = (key: string | undefined) => {
    if (!key) return;
    setFocus(key);
    root.current
      ?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)
      ?.focus();
  };
  const toggle = (id: string, open: boolean) =>
    setClosed((old) => {
      const next = new Set(old);
      if (open) next.delete(id);
      else next.add(id);
      return next;
    });

  const onKeyDown = (event: React.KeyboardEvent) => {
    const key = (event.target as HTMLElement).dataset.key;
    if (!key) return;
    const [group = "", item] = key.split("/");
    const at = visible.indexOf(key);
    if (event.key === "ArrowDown") moveTo(visible[at + 1]);
    else if (event.key === "ArrowUp") moveTo(visible[at - 1]);
    else if (event.key === "Home") moveTo(visible[0]);
    else if (event.key === "End") moveTo(visible.at(-1));
    else if (event.key === "ArrowRight" && !item) {
      if (closed.has(group)) toggle(group, true);
      else if (visible[at + 1]?.startsWith(`${group}/`))
        moveTo(visible[at + 1]);
    } else if (event.key === "ArrowLeft") {
      if (item) moveTo(group);
      else toggle(group, false);
    } else if (event.key === "Enter" || event.key === " ") {
      if (item) onOpenItem(group, item);
      else onOpenGroup(group);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      ref={root}
      role="tree"
      aria-label={label}
      onKeyDown={onKeyDown}
      className="flex min-w-0 flex-col"
    >
      {groups.map((group, groupAt) => {
        const open = !closed.has(group.id);
        const groupSelected = group.id === selectedGroup && !selectedItem;
        const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
        // Flat rows with levels, so a group is named by its own text only.
        return (
          <React.Fragment key={group.id}>
            <div
              role="treeitem"
              aria-level={1}
              aria-setsize={groups.length}
              aria-posinset={groupAt + 1}
              aria-expanded={open}
              aria-selected={groupSelected}
              data-key={group.id}
              tabIndex={stop === group.id ? 0 : -1}
              className={cn(
                ROW,
                "h-row px-2 font-strong outline-none focus-visible:bg-hover",
                groupSelected
                  ? "bg-selected text-selected-fg"
                  : "bg-group hover:bg-hover",
              )}
              onClick={() => {
                setFocus(group.id);
                onOpenGroup(group.id);
              }}
            >
              <span
                aria-hidden
                className="flex shrink-0 text-fg-dim"
                onClick={(event) => {
                  event.stopPropagation();
                  toggle(group.id, !open);
                }}
              >
                <Chevron className="size-icon" />
              </span>
              <span className="min-w-0 flex-1 truncate">{group.name}</span>
              <span className="shrink-0 text-small font-normal text-fg-dim">
                {group.items.length}
              </span>
            </div>
            {open &&
              group.items.map((item, itemAt) => {
                const key = `${group.id}/${item.id}`;
                const selected =
                  group.id === selectedGroup && item.id === selectedItem;
                return (
                  <div
                    key={item.id}
                    role="treeitem"
                    aria-level={2}
                    aria-setsize={group.items.length}
                    aria-posinset={itemAt + 1}
                    aria-selected={selected}
                    data-key={key}
                    tabIndex={stop === key ? 0 : -1}
                    className={cn(
                      ROW,
                      "min-h-row py-1 ps-6 pe-3 outline-none",
                      selected
                        ? "bg-selected text-selected-fg"
                        : "hover:bg-hover focus-visible:bg-hover",
                    )}
                    onClick={() => {
                      setFocus(key);
                      onOpenItem(group.id, item.id);
                    }}
                  >
                    {item.icon && (
                      <span aria-hidden className="flex shrink-0">
                        {item.icon}
                      </span>
                    )}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{item.name}</span>
                      {item.detail && (
                        <span
                          className={cn(
                            "truncate text-small",
                            !selected && "text-fg-dim",
                          )}
                        >
                          {item.detail}
                        </span>
                      )}
                    </span>
                    {item.end}
                  </div>
                );
              })}
          </React.Fragment>
        );
      })}
    </div>
  );
}
