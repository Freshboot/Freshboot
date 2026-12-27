import * as React from "react";
import { SearchIcon } from "@/components/icons";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/dialog";
import { cn } from "@/lib/utils";

export interface FindItem {
  id: string;
  title: string;
  /** Dim text at the right. */
  hint?: string;
  icon?: React.ReactNode;
  /** Other words that find it. */
  keywords?: string;
  run(): void;
}

export interface FindSection {
  id: string;
  title: string;
  items: FindItem[];
}

/**
 * A box over the page with a search field and what it finds, grouped. Up and
 * down pick, Enter runs, Escape closes.
 */
export function FindBox({
  label,
  placeholder,
  nothing,
  query,
  onQuery,
  sections,
  onClose,
}: {
  label: string;
  placeholder: string;
  /** Said when nothing matches. */
  nothing: string;
  query: string;
  onQuery: (query: string) => void;
  sections: FindSection[];
  onClose: () => void;
}) {
  const [picked, setPicked] = React.useState(0);
  const id = React.useId();
  const [before] = React.useState(() => document.activeElement);
  const ran = React.useRef(false);
  const items = sections.flatMap((section) => section.items);
  const index = Math.min(picked, Math.max(0, items.length - 1));
  const optionId = (at: number) => `${id}-${at}`;

  React.useEffect(() => {
    document
      .getElementById(`${id}-${index}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [id, index]);

  const run = (item: FindItem | undefined) => {
    if (!item) return;
    ran.current = true;
    onClose();
    item.run();
  };

  let at = -1;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="gap-0 overflow-hidden p-0"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // What was run moves the focus itself.
          if (!ran.current && before instanceof HTMLElement) before.focus();
        }}
      >
        <DialogTitle className="sr-only">{label}</DialogTitle>
        <DialogDescription className="sr-only">{placeholder}</DialogDescription>
        <div className="flex h-tab-bar shrink-0 items-center gap-2 px-3">
          <SearchIcon className="size-icon shrink-0 text-fg-dim" />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-activedescendant={items.length ? optionId(index) : undefined}
            aria-label={placeholder}
            placeholder={placeholder}
            value={query}
            onChange={(event) => {
              onQuery(event.target.value);
              setPicked(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                setPicked((index + 1) % Math.max(1, items.length));
              } else if (event.key === "ArrowUp") {
                setPicked(
                  (index - 1 + items.length) % Math.max(1, items.length),
                );
              } else if (event.key === "Enter") run(items[index]);
              else return;
              event.preventDefault();
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-medium text-fg outline-none placeholder:text-fg-dim"
          />
        </div>
        <div
          id={`${id}-list`}
          role="listbox"
          aria-label={label}
          className="max-h-dialog min-h-0 overflow-y-auto line-t py-1"
        >
          {sections.map((section) => (
            <div
              key={section.id}
              role="group"
              aria-labelledby={`${id}-${section.id}`}
            >
              <div
                id={`${id}-${section.id}`}
                role="presentation"
                className="px-3 pt-2 pb-1 text-small text-fg-dim"
              >
                {section.title}
              </div>
              {section.items.map((item) => {
                at += 1;
                const own = at;
                const on = own === index;
                return (
                  <div
                    key={item.id}
                    id={optionId(own)}
                    role="option"
                    aria-selected={on}
                    onMouseMove={() => setPicked(own)}
                    onClick={() => run(item)}
                    className={cn(
                      "flex h-row cursor-default items-center gap-2 px-3 text-normal pointer-coarse:min-h-touch [&>svg]:size-icon [&>svg]:shrink-0",
                      on && "bg-selected text-selected-fg",
                    )}
                  >
                    {item.icon}
                    <span className="min-w-0 flex-1 truncate">
                      {item.title}
                    </span>
                    {item.hint && (
                      <span
                        className={cn(
                          "shrink-0 text-small",
                          !on && "text-fg-dim",
                        )}
                      >
                        {item.hint}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        {!items.length && (
          <p role="status" className="px-3 pb-4 text-center text-fg-dim">
            {nothing}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
