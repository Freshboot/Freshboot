import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BrandLogo } from "@/components/brand-logo";
import { ShortFormLayout } from "@/components/layouts/layouts";
import { Pane } from "@/components/pane";
import { useTitle } from "@/lib/title";

/** The page around signing in: the mark, a title and one short form. */
export function AuthFrame({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  useTitle(title);
  return (
    <Pane as="main" className="fixed inset-0 flex">
      <ShortFormLayout
        header={
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-2">
              <span aria-hidden className="flex">
                <BrandLogo className="size-touch" />
              </span>
              <span className="text-large font-strong">{t("app.name")}</span>
            </div>
            <div className="flex flex-col gap-1">
              <h1 className="text-title font-strong">{title}</h1>
              {hint && <p className="text-fg-dim">{hint}</p>}
            </div>
          </div>
        }
      >
        {children}
      </ShortFormLayout>
    </Pane>
  );
}
