import { createContext, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDownIcon, ChevronRightIcon } from "@/components/icons";
import { DocsLink } from "@/components/docs-link";
import { Card } from "@/components/card";
import type { DocsPage } from "@/lib/docs";
import { cn } from "@/lib/utils";
import type React from "react";
import { CardIconContext } from "@/components/card-icon-context";

const InCardContext = createContext(false);

/**
 * The one form section: a rounded box in the frame color with a header
 * (title, actions, help button) and its rows under a line. It is a Card, so
 * inside another card it draws no second box.
 */
export function SectionCard({
  title,
  icon,
  action,
  actions,
  help,
  children,
  className,
  bodyClassName,
}: {
  title: React.ReactNode;
  icon?: React.ReactNode;
  /** Old name for actions. */
  action?: React.ReactNode;
  /** Buttons at the right of the header. */
  actions?: React.ReactNode;
  /** A docs page, shown as the help button in the header. */
  help?: { core?: DocsPage; href?: string | null };
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  const fallbackIcon = useContext(CardIconContext);
  return (
    <Card
      as="section"
      data-slot="section-card"
      title={title}
      titleAs="h2"
      icon={icon ?? (title ? fallbackIcon : null) ?? undefined}
      actions={
        actions || action || help ? (
          <>
            {actions}
            {action}
            {help && <DocsLink {...help} />}
          </>
        ) : undefined
      }
      scroll={false}
      bodyClassName={cn("gap-3", bodyClassName)}
      className={className}
    >
      <InCardContext.Provider value>{children}</InCardContext.Provider>
    </Card>
  );
}

/**
 * Settings few people change, in their own block: a header you click to
 * open, then its rows on a color of their own. Inside a section card it
 * spans the card's full width on the content color; elsewhere it is its own
 * rounded box in the frame color. It stays in
 * the page while closed, so the browser can find a row inside.
 */
export function AdvancedBlock({
  title,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  className,
  children,
}: {
  title?: React.ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const inCard = useContext(InCardContext);
  const [own, setOwn] = useState(defaultOpen);
  const open = openProp ?? own;
  return (
    <details
      data-advanced=""
      data-slot="advanced-block"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next === open) return;
        if (openProp === undefined) setOwn(next);
        onOpenChange?.(next);
      }}
      className={cn(
        "flex flex-col",
        inCard
          ? "-mx-3 line-t line-b bg-content last:-mb-3 last:border-b-0"
          : "overflow-hidden rounded-card line-box bg-frame",
        className,
      )}
    >
      <summary className="flex h-row cursor-pointer list-none items-center gap-2 px-3 text-normal font-strong text-fg hover:bg-hover pointer-coarse:h-touch [&::-webkit-details-marker]:hidden [&_svg]:size-icon [&_svg]:text-fg-dim">
        {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
        {title ?? t("common.advanced")}
      </summary>
      <div className="flex flex-col gap-3 line-t p-3">{children}</div>
    </details>
  );
}

/**
 * Sections side by side on a wide screen: the main ones at the left and
 * extras at the right. One column when narrow.
 */
export function SectionColumns({
  side,
  className,
  children,
}: {
  /** The right column, like extras and tools. */
  side?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div data-slot="section-columns" className={cn("@container", className)}>
      <div className="flex flex-col gap-3 @5xl:grid @5xl:grid-cols-5 @5xl:items-start">
        <div className="flex min-w-0 flex-col gap-3 @5xl:col-span-3">
          {children}
        </div>
        {side && (
          <div className="flex min-w-0 flex-col gap-3 @5xl:col-span-2">
            {side}
          </div>
        )}
      </div>
    </div>
  );
}
