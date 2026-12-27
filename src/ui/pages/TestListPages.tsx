import { useTranslation } from "react-i18next";
import { AddButton } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { BeakerIcon, ChecklistIcon } from "@/components/icons";
import { TableLayout } from "@/components/layouts/layouts";
import { live } from "@/data/live";
import { useCan } from "@/data/session";
import { navigate } from "@/lib/router";
import { TestsTable } from "@/pages/TestsTable";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";

export function TestsPage() {
  const { t } = useTranslation();
  const member = useCan("member");
  const all = live.use((state) => state.tests);
  const error = live.use((state) => state.error);
  const tests = all?.filter((test) => test.state !== "finished");
  const add = member && (
    <AddButton
      label={t("nav.newTest")}
      variant="primary"
      onClick={() => navigate("/tests/new")}
    />
  );
  return (
    <Page crumbs={[{ label: t("nav.tests"), icon: <BeakerIcon /> }]}>
      {tests?.length === 0 ? (
        <EmptyState
          icon={BeakerIcon}
          title={t("frame.treeEmpty")}
          hint={member ? t("tests.emptyHint") : t("tests.emptyViewer")}
          action={add}
        />
      ) : (
        <TableLayout actions={add}>
          {tests ? (
            <TestsTable tests={tests} label={t("nav.tests")} />
          ) : (
            <Waiting error={error} />
          )}
        </TableLayout>
      )}
    </Page>
  );
}

export function ResultsPage() {
  const { t } = useTranslation();
  const all = live.use((state) => state.tests);
  const error = live.use((state) => state.error);
  const tests = all?.filter((test) => test.state === "finished");
  return (
    <Page crumbs={[{ label: t("nav.results"), icon: <ChecklistIcon /> }]}>
      {!tests ? (
        <Waiting error={error} />
      ) : tests.length === 0 ? (
        <EmptyState
          icon={ChecklistIcon}
          title={t("results.empty")}
          hint={t("results.emptyHint")}
        />
      ) : (
        <TestsTable tests={tests} label={t("nav.results")} />
      )}
    </Page>
  );
}
