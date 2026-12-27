import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { AlertIcon } from "@/components/icons";

/** Something in the app broke. Loading it again is the way out. */
export function ErrorPage() {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className="flex min-h-0 flex-1 flex-col items-center justify-center"
    >
      <EmptyState
        icon={AlertIcon}
        title={t("errors.broken")}
        hint={t("errors.brokenHint")}
        action={
          <Button variant="primary" onClick={() => window.location.reload()}>
            {t("errors.reload")}
          </Button>
        }
      />
    </div>
  );
}
