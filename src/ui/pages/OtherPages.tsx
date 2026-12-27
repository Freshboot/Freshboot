import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { AlertIcon, AppsIcon, BeakerIcon } from "@/components/icons";
import { useCan } from "@/data/session";
import { navigate } from "@/lib/router";
import { Page } from "@/shell/Page";

export function AppsPage() {
  const { t } = useTranslation();
  return (
    <Page crumbs={[{ label: t("nav.apps"), icon: <AppsIcon /> }]}>
      <EmptyState
        icon={AppsIcon}
        title={t("apps.empty")}
        hint={t("apps.emptyHint")}
      />
    </Page>
  );
}

export function NewTestPage() {
  const { t } = useTranslation();
  const member = useCan("member");
  return (
    <Page
      crumbs={[
        { label: t("nav.tests"), path: "/tests", icon: <BeakerIcon /> },
        { label: t("nav.newTest") },
      ]}
    >
      <EmptyState
        icon={BeakerIcon}
        title={member ? t("newTest.notYet") : t("newTest.notAllowed")}
        hint={member ? t("newTest.notYetHint") : undefined}
      />
    </Page>
  );
}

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
