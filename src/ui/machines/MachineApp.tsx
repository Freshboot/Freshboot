import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { buildLabel } from "@/apps/actions";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import {
  GlobeIcon,
  PackageIcon,
  SyncIcon,
  UploadIcon,
} from "@/components/icons";
import { List, ListRow } from "@/components/list";
import { get } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { pickFiles } from "@/lib/pick-files";
import { Build } from "@/types/apps";
import { Operation, type Machine, type Test } from "@/types/tests";
import { act, openInstalled, operationProblem } from "./send-files";
import { useTimeline } from "./use-timeline";

/** The build of a test. Null when it has none or it was deleted. */
function useBuild(id: string | undefined) {
  const [build, setBuild] = useState<Build | null>(null);
  useEffect(() => {
    const load = new AbortController();
    setBuild(null);
    if (id) {
      get(`/builds/${id}`, Build, load.signal).then(setBuild, () => {});
    }
    return () => load.abort();
  }, [id]);
  return build;
}

/** The apps installers added since the machine was clean, as they said it. */
function useInstalled(machine: Machine) {
  const { entries } = useTimeline(machine.test, machine.id);
  const done = (entries ?? [])
    .filter(
      ({ run, operation }) =>
        run === machine.state.run &&
        operation?.kind === "install" &&
        operation.state === "done",
    )
    .map(({ operation }) => operation!.id)
    .join(" ");
  const [apps, setApps] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    let current = true;
    const ids = done ? done.split(" ") : [];
    Promise.all(ids.map((id) => get(`/operations/${id}`, Operation))).then(
      (all) => {
        if (!current) return;
        const found = all.flatMap((one) =>
          one.kind === "install" ? (one.result?.apps ?? []) : [],
        );
        setApps([...new Map(found.map((app) => [app.id, app])).values()]);
      },
      () => {},
    );
    return () => void (current = false);
  }, [done]);
  return apps;
}

/** The app that is tested on a machine: open it or install it once more. */
export function MachineApp({
  test,
  machine,
  onFiles,
}: {
  test: Test;
  machine: Machine;
  onFiles: (files: File[]) => void;
}) {
  const { t } = useTranslation();
  const build = useBuild(test.setup.build);
  const installed = useInstalled(machine);
  const [doing, setDoing] = useState<string | null>(null);
  const busy =
    doing !== null ||
    ["copying", "installing", "opening"].includes(machine.state.state);

  const run = async (id: string, work: () => Promise<Operation | null>) => {
    setDoing(id);
    try {
      const operation = await work();
      const problem = operation && operationProblem(t, operation);
      if (problem) toast.error(problem);
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    setDoing(null);
  };
  const launch = (target: object) => act(machine.id, "launch", { target });
  const again = () =>
    run("again", async () => {
      const install = await act(machine.id, "install");
      if (install.state !== "done") return install;
      return openInstalled(machine.id, install);
    });

  const url = build?.url;
  return (
    <div className="flex flex-col gap-3 p-3">
      {build ? (
        <>
          <p className="break-words">
            {build.app.name}{" "}
            <span className="text-fg-dim">{buildLabel(t, build)}</span>
          </p>
          <span>
            {url ? (
              <Button
                busy={doing === "url"}
                disabled={busy && doing !== "url"}
                onClick={() =>
                  void run("url", () => launch({ kind: "url", url }))
                }
              >
                <GlobeIcon />
                <span className="truncate">
                  {t("machineApp.page", { url })}
                </span>
              </Button>
            ) : (
              <Button
                busy={doing === "again"}
                disabled={busy && doing !== "again"}
                onClick={() => void again()}
              >
                <SyncIcon />
                {t("machineApp.again")}
              </Button>
            )}
          </span>
        </>
      ) : (
        !installed.length && (
          <EmptyState
            icon={PackageIcon}
            title={t("machineApp.none")}
            hint={t("machineApp.noneHint")}
            action={
              <Button onClick={() => void pickFiles().then(onFiles)}>
                <UploadIcon />
                {t("files.send")}
              </Button>
            }
          />
        )
      )}
      <List label={t("machineApp.installed")}>
        {installed.map((app) => (
          <ListRow
            key={app.id}
            icon={<PackageIcon />}
            title={app.name}
            actions={
              <Button
                aria-label={t("machineApp.open", { name: app.name })}
                busy={doing === app.id}
                disabled={busy && doing !== app.id}
                onClick={() =>
                  void run(app.id, () => launch({ kind: "app", id: app.id }))
                }
              >
                {t("apps.open")}
              </Button>
            }
          />
        ))}
      </List>
    </div>
  );
}
