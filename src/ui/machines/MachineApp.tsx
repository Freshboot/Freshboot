import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { buildLabel, useCanChange } from "@/apps/actions";
import { Button, IconButton } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine } from "@/components/form-row";
import {
  GlobeIcon,
  PackageIcon,
  PinIcon,
  SearchIcon,
  SyncIcon,
  TrashIcon,
  UploadIcon,
} from "@/components/icons";
import { List, ListRow } from "@/components/list";
import { useLoad } from "@/data/use-load";
import { ask, get } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { pickFiles } from "@/lib/pick-files";
import { attempt } from "@/settings/save";
import { App, Build, defaultOpenSettings } from "@/types/apps";
import { hostMethods } from "@/types/host-protocol";
import type { Machine, Operation, Test } from "@/types/tests";
import { showDetails } from "./details";
import { act, openInstalled, operationProblem } from "./send-files";
import { useTimeline } from "./use-timeline";

const Installed = hostMethods["machine.apps"].result;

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

/** What can be opened and was not there when the machine was clean. */
function useInstalled(machine: Machine) {
  const { entries } = useTimeline(machine.test, machine.id);
  // A person may install something too, so every change is worth a look.
  const changes = (entries ?? []).filter(
    ({ run, operation }) =>
      run === machine.state.run &&
      (operation?.kind === "install" || operation?.kind === "uninstall") &&
      operation.state !== "running",
  ).length;
  const { run } = machine.state;
  const found = useLoad(`/machines/${machine.id}/apps`, Installed);
  const { reload } = found;
  const [seen, setSeen] = useState(`${run} ${changes}`);
  useEffect(() => {
    if (seen === `${run} ${changes}`) return;
    setSeen(`${run} ${changes}`);
    reload();
  }, [seen, run, changes, reload]);
  return found;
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
  const apps = installed.data?.apps ?? [];
  const system = machine.system.id;
  const { data: app } = useLoad(build ? `/apps/${build.app.id}` : null, App, [
    "app.changed",
  ]);
  const settings = app?.install[system] ?? defaultOpenSettings;
  const canChange = useCanChange();
  const mayPin = app !== null && canChange(app) && !build?.url;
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

  const uninstall = (id: string, name: string) =>
    run(`-${id}`, async () => {
      const operation = await act(machine.id, "uninstall", { app: id });
      if (operation.state === "done") {
        toast.success(t("machineApp.uninstalled", { name }), {
          description:
            operation.kind === "uninstall"
              ? operation.result?.message
              : undefined,
          action: {
            label: t("machineApp.left"),
            onClick: () => showDetails("changes"),
          },
        });
      }
      return operation;
    });
  const pin = (open: string | null) =>
    attempt(t, () =>
      ask(
        "PUT",
        `/apps/${build?.app.id}/install/${system}`,
        { ...settings, open },
        App,
      ),
    );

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
        !apps.length && (
          <EmptyState
            icon={PackageIcon}
            title={t("machineApp.none")}
            hint={t("machineApp.noneHint")}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Button onClick={() => void pickFiles().then(onFiles)}>
                  <UploadIcon />
                  {t("files.send")}
                </Button>
                <Button onClick={installed.reload}>
                  <SearchIcon />
                  {t("machineApp.look")}
                </Button>
              </div>
            }
          />
        )
      )}
      {(build || apps.length > 0) && (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-strong">{t("machineApp.installed")}</h2>
            <IconButton label={t("machineApp.look")} onClick={installed.reload}>
              <SearchIcon />
            </IconButton>
          </div>
          {installed.error && <ErrorLine>{installed.error}</ErrorLine>}
          <List
            label={t("machineApp.installed")}
            empty={
              <p className="p-2 text-fg-dim">
                {installed.data ? t("machineApp.nothing") : t("common.loading")}
              </p>
            }
          >
            {apps.map(({ id, name }) => (
              <ListRow
                key={id}
                icon={<PackageIcon />}
                title={name}
                actions={
                  <>
                    {mayPin && (apps.length > 1 || settings.open === name) && (
                      <IconButton
                        label={t("machineApp.openFirst", { name })}
                        aria-pressed={settings.open === name}
                        onClick={() =>
                          void pin(settings.open === name ? null : name)
                        }
                      >
                        <PinIcon />
                      </IconButton>
                    )}
                    <IconButton
                      label={t("machineApp.uninstall", { name })}
                      busy={doing === `-${id}`}
                      disabled={busy && doing !== `-${id}`}
                      onClick={() => void uninstall(id, name)}
                    >
                      <TrashIcon />
                    </IconButton>
                    <Button
                      variant="ghost"
                      aria-label={t("machineApp.open", { name })}
                      busy={doing === id}
                      disabled={busy && doing !== id}
                      onClick={() =>
                        void run(id, () => launch({ kind: "app", id }))
                      }
                    >
                      {t("apps.open")}
                    </Button>
                  </>
                }
              />
            ))}
          </List>
        </section>
      )}
    </div>
  );
}
