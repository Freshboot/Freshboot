import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { DocsLink } from "@/components/docs-link";
import { ChevronRightIcon } from "@/components/icons";
import { Pane, ToolRow } from "@/components/pane";
import type { DocsPage } from "@/lib/docs";
import { navigate } from "@/lib/router";
import { useTitle } from "@/lib/title";

export interface Crumb {
  label: string;
  /** Left out for the place that is shown. */
  path?: string;
  icon?: ReactNode;
}

/** A page inside the frame: where you are in the tool row, then the page. */
export function Page({
  crumbs,
  tools,
  docs,
  children,
}: {
  crumbs: Crumb[];
  /** Buttons at the right of the tool row. */
  tools?: ReactNode;
  /** The docs page about this one, shown as a help button. */
  docs?: DocsPage;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const title = crumbs.at(-1)?.label ?? t("app.name");
  useTitle(title);
  return (
    <>
      <h1 className="sr-only">{title}</h1>
      <ToolRow aria-label={t("frame.toolRow")}>
        <nav
          aria-label={t("frame.breadcrumb")}
          className="flex min-w-0 items-center gap-1"
        >
          {crumbs.map((crumb, at) => (
            <Fragment key={at}>
              {at > 0 && (
                <ChevronRightIcon className="size-icon shrink-0 text-fg-dim" />
              )}
              {crumb.path ? (
                <Button
                  variant="ghost"
                  className="min-w-0 px-2"
                  onClick={() => navigate(crumb.path!)}
                >
                  {crumb.icon}
                  <span className="truncate">{crumb.label}</span>
                </Button>
              ) : (
                <span
                  aria-current="page"
                  className="flex min-w-0 items-center gap-2 px-2 font-strong [&>svg]:size-icon [&>svg]:shrink-0"
                >
                  {crumb.icon}
                  <span className="truncate">{crumb.label}</span>
                </span>
              )}
            </Fragment>
          ))}
        </nav>
        {(tools || docs) && (
          <div className="ms-auto flex shrink-0 items-center gap-1">
            {tools}
            {docs && <DocsLink core={docs} />}
          </div>
        )}
      </ToolRow>
      <Pane edge="top" className="flex min-h-0 min-w-0 flex-1 flex-col">
        {children}
      </Pane>
    </>
  );
}
