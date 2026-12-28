import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { buildLabel } from "@/apps/actions";
import { Button } from "@/components/button";
import { ChoiceCard } from "@/components/choice-card";
import { DropZone } from "@/components/drop-zone";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine, SectionHeading } from "@/components/form-row";
import { BeakerIcon, DeviceDesktopIcon } from "@/components/icons";
import { CardsLayout } from "@/components/layouts/layouts";
import { SystemIcon } from "@/components/system-icon";
import { live, showTest } from "@/data/live";
import { useCan, useMe } from "@/data/session";
import { ask } from "@/lib/api";
import { codeOf, errorText } from "@/lib/errors";
import { readLocalJson, saveLocalJson } from "@/lib/local-storage";
import { navigate, useQuery } from "@/lib/router";
import { readiness } from "@/lib/systems";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import { BuildDialog } from "@/systems/BuildDialog";
import type { Build } from "@/types/apps";
import { Test, type SystemOffer } from "@/types/tests";
import { AppField } from "./AppField";
import { allowedSizes, newTestOf, noOptions } from "./options";
import { OptionsBlock } from "./OptionsBlock";
import { recognize } from "./recognize";
import { useChosenBuild } from "./use-chosen-build";

const REMEMBERED = "freshboot-systems";
const Remembered = z.array(z.string()).max(100);

/** The files of a build that the chosen systems get. */
function neededFiles(build: Build, systems: SystemOffer[]) {
  const ids = build.picks
    .filter((pick) => systems.some(({ id }) => id === pick.system))
    .map((pick) => pick.file);
  return build.files.filter(({ id }) => ids.includes(id));
}

function NewTestForm() {
  const { t } = useTranslation();
  const { limits } = useMe();
  const offered = live.use((state) => state.systems);
  const systems = useMemo(
    () => offered?.map((system) => allowedSizes(system, limits)) ?? null,
    [offered, limits],
  );
  const loadError = live.use((state) => state.error);
  const chosen = useChosenBuild();
  const admin = useCan("admin");
  /** The system an admin asked to build from here. */
  const [toBuild, setToBuild] = useState<string | null>(null);
  const { build, adding, addFiles, addLink, pick, clear } = chosen;
  const [text, setText] = useState("");
  const [options, setOptions] = useState(noOptions);
  const [remembered, setRemembered] = useState<string[] | null>(
    () => Remembered.safeParse(readLocalJson(REMEMBERED)).data ?? null,
  );
  /** After a click on Open it waits for the file, then opens. */
  const [phase, setPhase] = useState<"idle" | "waiting" | "opening">("idle");
  /** The server said a file is not there yet and gets it. */
  const [asked, setAsked] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const linked = useQuery("build");
  useEffect(() => {
    if (linked) void pick(linked, "");
  }, [linked, pick]);

  const whyNot = (system: SystemOffer): string | undefined => {
    const state = readiness(system);
    if (state !== "ready") return t(`systems.state.${state}`);
    if (system.family === "windows" && !limits.windows) {
      return t("newTest.windowsNotAllowed");
    }
    if (!system.sizes.length) return t("newTest.tooLarge");
    if (!build || build.url !== null || build.state === "fetching") return;
    const found = build.picks.find((one) => one.system === system.id);
    return found?.file === null ? found.why || t("newTest.noFile") : undefined;
  };
  const possible = (systems ?? []).filter((system) => !whyNot(system));
  // Somebody new gets the first system, so one click opens a machine.
  const ids = remembered ?? possible.slice(0, 1).map(({ id }) => id);
  const picked = possible.filter(({ id }) => ids.includes(id));
  const suggested = build
    ? build.url === null
      ? `${build.app.name} ${buildLabel(t, build)}`
      : build.app.name
    : picked.map(({ name }) => name).join(", ") || t("newTest.clean");

  const open = useCallback(async () => {
    setPhase("opening");
    try {
      const test = await ask(
        "POST",
        "/tests",
        newTestOf(suggested, build?.id, picked, options),
        Test,
      );
      showTest(test);
      const [only, second] = test.machines;
      navigate(
        only && !second ? `/tests/${test.id}/${only.id}` : `/tests/${test.id}`,
      );
    } catch (problem) {
      const waits =
        codeOf(problem) === "not_ready" &&
        build &&
        neededFiles(build, picked).some(({ state }) => state !== "ready");
      if (waits) {
        setAsked(true);
        setPhase("waiting");
        return;
      }
      setPhase("idle");
      setFailed(errorText(t, problem));
    }
  }, [build, picked, options, suggested, t]);

  const needed = build ? neededFiles(build, picked) : [];
  const broken =
    build?.state === "failed" ||
    needed.some(({ state }) => state === "failed") ||
    chosen.error !== null;
  const problem =
    (needed.find(({ state }) => state === "failed") ?? build)?.error?.message ??
    null;
  const missing =
    adding !== null ||
    build?.state === "fetching" ||
    (asked && needed.some(({ state }) => state !== "ready"));
  useEffect(() => {
    if (phase !== "waiting") return;
    if (broken) {
      setPhase("idle");
      setFailed(problem);
    } else if (!missing) void open();
  }, [phase, missing, broken, open, problem]);

  const start = () => {
    if (!picked.length || phase !== "idle") return;
    const link = recognize(text);
    setFailed(null);
    setAsked(false);
    if (!build && !adding) {
      if (link) {
        setText("");
        void addLink(link.link);
      } else clear();
    }
    setPhase("waiting");
  };
  const cancel = () => setPhase("idle");
  const forget = () => {
    cancel();
    setFailed(null);
    clear();
    if (linked) navigate("/tests/new", { replace: true });
  };

  if (!systems) return <Waiting error={loadError} />;
  return (
    <DropZone
      onFiles={(files) => {
        cancel();
        void addFiles(files);
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <CardsLayout
        actions={
          <>
            <Button
              variant="primary"
              busy={phase !== "idle"}
              disabled={!picked.length}
              onClick={start}
            >
              {picked.length
                ? t("newTest.open", { count: picked.length })
                : t("newTest.openNone")}
            </Button>
            {phase === "waiting" && missing && (
              <>
                <Button variant="ghost" onClick={cancel}>
                  {t("newTest.cancel")}
                </Button>
                <span role="status" className="min-w-0 truncate text-fg-dim">
                  {t("newTest.waiting")}
                </span>
              </>
            )}
          </>
        }
      >
        <div className="flex flex-col gap-4">
          {failed && <ErrorLine>{failed}</ErrorLine>}
          <section className="flex flex-col gap-2">
            <SectionHeading title={t("newTest.what")} />
            <AppField
              chosen={chosen}
              text={text}
              onText={setText}
              onEmptyEnter={start}
              onClear={forget}
            />
          </section>
          <section className="flex flex-col gap-2">
            <SectionHeading title={t("newTest.systems")} />
            {systems.length ? (
              <div
                role="group"
                aria-label={t("newTest.systems")}
                className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,var(--fb-list)),1fr))] gap-3"
              >
                {systems.map((system) => (
                  <div key={system.id} className="flex min-w-0 flex-col gap-1">
                    <ChoiceCard
                      icon={<SystemIcon system={system} className="size-6" />}
                      title={system.name}
                      detail={
                        build && !build.url
                          ? build.files.find(
                              ({ id }) =>
                                id ===
                                build.picks.find(
                                  (one) => one.system === system.id,
                                )?.file,
                            )?.name
                          : undefined
                      }
                      reason={whyNot(system)}
                      checked={ids.includes(system.id)}
                      onChange={(on) => {
                        const next = on
                          ? [...ids, system.id]
                          : ids.filter((id) => id !== system.id);
                        setRemembered(next);
                        saveLocalJson(REMEMBERED, next);
                      }}
                    />
                    {admin &&
                      ["not_built", "failed"].includes(readiness(system)) && (
                        <Button
                          className="self-start"
                          onClick={() => setToBuild(system.id)}
                        >
                          {t("newTest.build", { name: system.name })}
                        </Button>
                      )}
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState
                icon={DeviceDesktopIcon}
                title={t("newTest.noSystems")}
                hint={t("newTest.noSystemsHint")}
              />
            )}
          </section>
          <OptionsBlock
            options={options}
            onChange={setOptions}
            systems={picked}
            build={build}
            name={suggested}
          />
        </div>
      </CardsLayout>
      <BuildDialog
        system={systems.find(({ id }) => id === toBuild) ?? null}
        onClose={() => setToBuild(null)}
      />
    </DropZone>
  );
}

/** Where a test begins: an app or none, some systems, and Open. */
export function NewTestPage() {
  const { t } = useTranslation();
  const member = useCan("member");
  return (
    <Page
      docs="firstTest"
      crumbs={[
        { label: t("nav.tests"), path: "/tests", icon: <BeakerIcon /> },
        { label: t("nav.newTest") },
      ]}
    >
      {member ? (
        <NewTestForm />
      ) : (
        <EmptyState icon={BeakerIcon} title={t("newTest.notAllowed")} />
      )}
    </Page>
  );
}
