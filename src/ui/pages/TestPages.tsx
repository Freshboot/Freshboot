import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCanChange } from "@/apps/actions";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { BeakerIcon } from "@/components/icons";
import { Pane } from "@/components/pane";
import { live } from "@/data/live";
import { useLoad } from "@/data/use-load";
import { MachineCard } from "@/machines/MachineCard";
import { MachineView } from "@/machines/MachineView";
import { useSendFiles } from "@/machines/SendFiles";
import { TestTools } from "@/machines/TestTools";
import { Wall } from "@/machines/Wall";
import { isOpen } from "@/lib/machines";
import { navigate } from "@/lib/router";
import { Waiting } from "@/pages/Waiting";
import { useFiles } from "@/results/files";
import { Screenshots } from "@/results/Screenshots";
import { TestBar, type TestView } from "@/results/TestBar";
import { Page } from "@/shell/Page";
import { Test } from "@/types/tests";

/** One test from what is kept current, or asked for when it is an old one. */
function useTest(id: string) {
  const known = live.use((state) => state.tests?.find((one) => one.id === id));
  const { data, error } = useLoad(`/tests/${id}`, Test, [
    "test.changed",
    "machine.changed",
  ]);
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

function TestWall({ test }: { test: Test }) {
  const { t } = useTranslation();
  const canChange = useCanChange()(test);
  const files = useSendFiles();
  const kept = useFiles(test.id);
  const [view, setView] = useState<TestView>("machines");
  const closed = !test.machines.some(isOpen);
  return (
    <Page
      crumbs={[
        { label: t("nav.tests"), path: "/tests", icon: <BeakerIcon /> },
        { label: test.name },
      ]}
      tools={<TestTools test={test} canChange={canChange} />}
      docs="wall"
    >
      {files.dialog}
      <TestBar
        test={test}
        view={view}
        onView={setView}
        closed={closed}
        canChange={canChange}
      />
      <Pane edge="top" className="flex min-h-0 flex-1 flex-col">
        {view === "machines" ? (
          <Wall machines={test.machines}>
            {(machine, place) => (
              <MachineCard
                {...place}
                machine={machine}
                canChange={canChange}
                onFiles={files.send}
                files={(kept.files ?? []).filter(
                  (file) => file.machine === machine.id,
                )}
              />
            )}
          </Wall>
        ) : (
          <Screenshots
            test={test}
            machines={test.machines}
            files={kept.files}
            canChange={canChange}
            downloadAll
          />
        )}
      </Pane>
    </Page>
  );
}

export function TestPage({ id }: { id: string }) {
  const { t } = useTranslation();
  const { test, error } = useTest(id);
  if (!test) return <NotThere title={t("tests.one")} error={error} />;
  return <TestWall key={test.id} test={test} />;
}

export function MachinePage({ id, machine }: { id: string; machine: string }) {
  const { t } = useTranslation();
  const canChange = useCanChange();
  const { test, error } = useTest(id);
  if (!test) return <NotThere title={t("tests.one")} error={error} />;
  const found = test.machines.find((one) => one.id === machine);
  if (found) {
    return (
      <MachineView
        key={found.id}
        test={test}
        machine={found}
        canChange={canChange(test)}
      />
    );
  }
  return (
    <Page
      crumbs={[
        { label: t("nav.tests"), path: "/tests", icon: <BeakerIcon /> },
        { label: test.name, path: `/tests/${id}` },
        { label: t("tests.noMachine") },
      ]}
    >
      <EmptyState
        title={t("tests.noMachine")}
        action={
          <Button onClick={() => navigate(`/tests/${id}`)}>
            {t("machine.backToTest")}
          </Button>
        }
      />
    </Page>
  );
}

/** Where "/" leads: to what runs, or to a new test when nothing does. */
export function StartPage({ member }: { member: boolean }) {
  const { t } = useTranslation();
  const tests = live.use((state) => state.tests);
  const error = live.use((state) => state.error);
  useEffect(() => {
    if (!tests) return;
    const runs = tests.some((test) => test.state !== "finished");
    navigate(member && !runs ? "/tests/new" : "/tests", { replace: true });
  }, [tests, member]);
  return (
    <Page crumbs={[{ label: t("nav.tests"), icon: <BeakerIcon /> }]}>
      <Waiting error={error} />
    </Page>
  );
}
