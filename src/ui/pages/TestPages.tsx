import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/empty-state";
import { FormRow } from "@/components/form-row";
import { BeakerIcon } from "@/components/icons";
import { List, ListRow } from "@/components/list";
import { SectionCard } from "@/components/section-card";
import { StatusDot } from "@/components/status";
import { SystemIcon } from "@/components/system-icon";
import { live } from "@/data/live";
import { useLoad } from "@/data/use-load";
import { machineText, machineTone } from "@/lib/machines";
import { navigate } from "@/lib/router";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import { Test } from "@/types/tests";

/** One test from what is kept current, or asked for when it is an old one. */
function useTest(id: string) {
  const known = live.use((state) => state.tests?.find((one) => one.id === id));
  const { data, error } = useLoad(`/tests/${id}`, Test);
  return { test: known ?? data, error };
}

function NotThere({ title, error }: { title: string; error: string | null }) {
  const { t } = useTranslation();
  return (
    <Page
      crumbs={[
        { label: t("nav.tests"), path: "/tests", icon: <BeakerIcon /> },
        { label: title },
      ]}
    >
      <Waiting error={error} />
    </Page>
  );
}

export function TestPage({ id }: { id: string }) {
  const { t } = useTranslation();
  const { test, error } = useTest(id);
  if (!test) return <NotThere title={t("tests.one")} error={error} />;
  return (
    <Page
      crumbs={[
        { label: t("nav.tests"), path: "/tests", icon: <BeakerIcon /> },
        { label: test.name },
      ]}
    >
      <List fill label={t("tests.machines")}>
        {test.machines.map((machine) => (
          <ListRow
            key={machine.id}
            navigation
            icon={<SystemIcon system={machine.system} />}
            title={machine.system.name}
            badges={<StatusDot tone={machineTone(machine)} />}
            detail={machineText(t, machine)}
            onSelect={() => navigate(`/tests/${test.id}/${machine.id}`)}
          />
        ))}
      </List>
    </Page>
  );
}

export function MachinePage({ id, machine }: { id: string; machine: string }) {
  const { t } = useTranslation();
  const { test, error } = useTest(id);
  const found = test?.machines.find((one) => one.id === machine);
  if (test && !found) {
    return (
      <Page
        crumbs={[
          { label: t("nav.tests"), path: "/tests", icon: <BeakerIcon /> },
          { label: test.name, path: `/tests/${id}` },
        ]}
      >
        <EmptyState title={t("tests.noMachine")} />
      </Page>
    );
  }
  if (!test || !found) {
    return <NotThere title={t("tests.one")} error={error} />;
  }
  return (
    <Page
      crumbs={[
        { label: t("nav.tests"), path: "/tests", icon: <BeakerIcon /> },
        { label: test.name, path: `/tests/${id}` },
        {
          label: found.system.name,
          icon: <SystemIcon system={found.system} />,
        },
      ]}
    >
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <SectionCard title={found.system.name}>
          <FormRow label={t("tests.state.title")}>
            <p className="flex items-center gap-2">
              <StatusDot tone={machineTone(found)} />
              {machineText(t, found)}
            </p>
          </FormRow>
          <FormRow label={t("tests.host")}>
            <p>{found.host?.name ?? t("tests.noHost")}</p>
          </FormRow>
        </SectionCard>
      </div>
    </Page>
  );
}
