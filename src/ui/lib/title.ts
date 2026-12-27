import { useEffect } from "react";
import { useTranslation } from "react-i18next";

/** Sets the window title. */
export function useTitle(title: string) {
  const { t } = useTranslation();
  const app = t("app.name");
  useEffect(() => {
    document.title = `${title} | ${app}`;
  }, [title, app]);
}
