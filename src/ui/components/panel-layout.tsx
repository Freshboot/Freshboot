import type React from "react";
import { cn } from "@/lib/utils";
import { Separator } from "@/components/separator";
import { DocsLink } from "@/components/docs-link";
import { PANEL } from "@/components/panel-sizes";

/** Makes every control in a toolbar row the same 32px height. */
const TOOLBAR_FIT =
  "[&_[data-slot=button][data-size=sm]]:h-control [&_[data-slot=button][data-size=xs]]:h-control [&_[data-slot=button][data-size=icon-sm]]:size-control [&_[data-slot=button][data-size=icon-xs]]:size-control [&_[data-slot=input]]:h-control [&_[data-slot=select-trigger]]:h-control";

/** The header, toolbar band and body every tab and panel draws. */
export function PanelShell({
  chrome = true,
  icon,
  title,
  status,
  leading,
  actions,
  toolbar,
  tabs,
  footer,
  scroll = true,
  docs,
  className,
  children,
}: {
  /** False inside a sidebar, which draws its own header. */
  chrome?: boolean;
  icon?: React.ReactNode;
  title?: React.ReactNode;
  /** Short caption beside the title, like "12 of 18 running". */
  status?: React.ReactNode;
  /** Sits before the title, like a back button. */
  leading?: React.ReactNode;
  actions?: React.ReactNode;
  toolbar?: React.ReactNode;
  /** A row of view tabs (a button group) in place of a toolbar. */
  tabs?: React.ReactNode;
  /** A bar pinned under the body, like Cancel and Save. */
  footer?: React.ReactNode;
  /** False when the body scrolls itself. */
  scroll?: boolean;
  /** Docs URL for this screen, shown as a book icon in the header. */
  docs?: string | null;
  className?: string;
  children: React.ReactNode;
}) {
  const body = (
    <div
      className={cn(
        // Relative, so hidden inputs scroll with it and don't stretch the page.
        "relative flex min-h-0 flex-1 flex-col",
        scroll && "overflow-y-auto thin-scrollbar",
        className,
      )}
    >
      {children}
    </div>
  );

  const bands = (
    <>
      {tabs && (
        <div
          className={`flex shrink-0 items-center border-b border-line ${PANEL.band} ${TOOLBAR_FIT}`}
        >
          {tabs}
        </div>
      )}
      {toolbar && (
        <div
          className={`flex shrink-0 items-center gap-2 border-b border-line ${PANEL.band} ${TOOLBAR_FIT}`}
        >
          {toolbar}
        </div>
      )}
    </>
  );

  const foot = footer && (
    <div
      className={`flex shrink-0 items-center gap-2 border-t border-line px-3 py-2 ${TOOLBAR_FIT}`}
    >
      {footer}
    </div>
  );

  if (!chrome) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {bands}
        {body}
        {foot}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-content">
      <header
        className={`flex ${PANEL.header} shrink-0 flex-row items-center border-b border-line`}
      >
        {leading && (
          <div className="flex shrink-0 items-center ps-2">{leading}</div>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2 px-3">
          {icon && <span className="shrink-0 text-link">{icon}</span>}
          <span className="peer/title truncate text-medium font-strong has-[>[data-slot=segmented]]:overflow-x-auto">
            {title}
          </span>
          {status && (
            <>
              <Separator
                orientation="vertical"
                className="h-4 data-[orientation=vertical]:self-center max-sm:hidden"
              />
              <span className="truncate text-small font-strong text-fg-dim peer-has-[>[data-slot=segmented]]/title:flex-1 max-sm:hidden">
                {status}
              </span>
            </>
          )}
        </div>
        {(actions || docs) && (
          <div className="flex shrink-0 items-center gap-1 px-2">
            {actions}
            {docs && <DocsLink href={docs} variant="icon" />}
          </div>
        )}
      </header>
      {bands}
      {body}
      {foot}
    </div>
  );
}
