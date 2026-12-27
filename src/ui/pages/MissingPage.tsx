import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { AlertIcon } from "@/components/icons";
import { navigate } from "@/lib/router";
import { Page } from "@/shell/Page";

export function MissingPage() {
  const { t } = useTranslation();
  return (
    <Page crumbs={[{ label: t("missing.title") }]}>
      <EmptyState
        icon={AlertIcon}
        title={t("missing.title")}
        hint={t("missing.hint")}
        action={
          <Button variant="primary" onClick={() => navigate("/tests")}>
            {t("missing.home")}
          </Button>
        }
      />
    </Page>
  );
}
