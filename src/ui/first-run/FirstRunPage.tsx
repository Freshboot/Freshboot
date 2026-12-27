import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { BrandLogo } from "@/components/brand-logo";
import { Button } from "@/components/button";
import { ChoiceCard } from "@/components/choice-card";
import { SectionHeading } from "@/components/form-row";
import { ShortFormLayout } from "@/components/layouts/layouts";
import { Pane } from "@/components/pane";
import { SystemIcon } from "@/components/system-icon";
import { live } from "@/data/live";
import { ADD_HOST } from "@/hosts/add-host";
import { errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { gigabytes } from "@/lib/systems";
import { useTitle } from "@/lib/title";
import { Waiting } from "@/pages/Waiting";
import { startBuild, systemPath } from "@/systems/api";
import { HostChecks } from "@/systems/HostChecks";
import { openLicenses } from "@/systems/licenses";
import { LicenseRows } from "@/systems/LicenseRows";
import { openMachine } from "@/systems/open-machine";
import { useLicenses } from "@/systems/use-licenses";
import { NO_CHOICE, sourceOf } from "@/systems/windows-source";
import { WindowsSource } from "@/systems/WindowsSource";
import { BUILTIN_HOST, type Host } from "@/types/api";
import type { SystemOffer } from "@/types/tests";

/** Debian is built the quickest, Windows is what most people ask for next. */
const rank = ({ id, family }: SystemOffer) =>
  id.startsWith("debian") ? 0 : family === "windows" ? 1 : 2;

function SystemChoice({
  host,
  systems,
}: {
  host: Host;
  systems: SystemOffer[];
}) {
  const { t } = useTranslation();
  const accepted = useLicenses();
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [everything, setEverything] = useState(false);
  const [choice, setChoice] = useState(NO_CHOICE);
  const memoryMb = host.facts!.memoryMb;

  const offered = systems
    .flatMap((system) => {
      const here = system.hosts.find(({ id }) => id === host.id);
      return here ? [{ system, here }] : [];
    })
    .sort((a, b) => rank(a.system) - rank(b.system));
  const whyNot = ({ system, here }: (typeof offered)[number]) => {
    if (here.build) return t("systems.state.building");
    if (here.state === "ready") return t("systems.state.ready");
    if (system.sizes[0]!.memoryMb >= memoryMb) return t("firstRun.noMemory");
    return undefined;
  };
  const possible = offered.filter((one) => !whyNot(one));
  const built = offered.find(({ here }) => here.state === "ready");
  const building = offered.find(({ here }) => here.build);
  // One good suggestion for somebody who has nothing yet.
  const suggested =
    built || building ? [] : possible.slice(0, 1).map((one) => one.system.id);
  const ids = chosen ?? suggested;
  const picked = possible
    .map((one) => one.system)
    .filter(({ id }) => ids.includes(id));
  const open = accepted ? openLicenses(picked, accepted) : null;
  // Debian and Windows first, so the page stays short.
  const shown = offered.filter(
    (one) =>
      everything ||
      rank(one.system) < 2 ||
      one.here.build ||
      one.here.state === "ready",
  );
  const windows = picked.some(({ family }) => family === "windows");
  const source = sourceOf(choice);
  const ready =
    host.facts!.kvm.ok &&
    picked.length > 0 &&
    !(windows && source === null) &&
    open?.every((license) => checked.has(license));

  const build = async () => {
    setBusy(true);
    try {
      for (const system of picked) {
        await startBuild(host.id, system.id, {
          accepted: [...checked],
          ...(system.family === "windows" && source && { source }),
        });
      }
      navigate(systemPath(picked[0]!.id));
    } catch (problem) {
      setBusy(false);
      toast.error(errorText(t, problem));
    }
  };

  const detail = (system: SystemOffer) =>
    [
      ...(system.resultMb
        ? [t("firstRun.onDisk", { gb: gigabytes(system.resultMb) })]
        : []),
      t("firstRun.memory", { gb: gigabytes(system.sizes[0]!.memoryMb) }),
      ...(system.buildMb
        ? [t("firstRun.toBuild", { gb: gigabytes(system.buildMb) })]
        : []),
    ].join(" | ");

  return (
    <>
      {built && (
        <div className="flex flex-wrap items-center gap-2">
          <p>{t("firstRun.built", { name: built.system.name })}</p>
          <Button
            variant="primary"
            onClick={() => void openMachine(t, built.system)}
          >
            {t("build.open")}
          </Button>
        </div>
      )}
      {building && (
        <div className="flex flex-wrap items-center gap-2">
          <p>{t("firstRun.building", { name: building.system.name })}</p>
          <Button onClick={() => navigate(systemPath(building.system.id))}>
            {t("build.watch")}
          </Button>
        </div>
      )}
      <section className="flex flex-col gap-2">
        <SectionHeading title={t("firstRun.pick")} />
        <div
          role="group"
          aria-label={t("firstRun.pick")}
          className="flex flex-col gap-2"
        >
          {shown.map((one) => (
            <ChoiceCard
              key={one.system.id}
              icon={<SystemIcon system={one.system} className="size-6" />}
              title={one.system.name}
              detail={detail(one.system)}
              reason={whyNot(one)}
              checked={ids.includes(one.system.id)}
              onChange={(on) =>
                setChosen(
                  on
                    ? [...ids, one.system.id]
                    : ids.filter((id) => id !== one.system.id),
                )
              }
            />
          ))}
        </div>
        {shown.length < offered.length && (
          <Button
            variant="ghost"
            className="self-start"
            onClick={() => setEverything(true)}
          >
            {t("firstRun.more")}
          </Button>
        )}
        <p className="text-small text-fg-dim">{t("firstRun.time")}</p>
      </section>
      {windows && (
        <section className="flex flex-col gap-2">
          <SectionHeading title={t("source.title")} />
          <WindowsSource host={host.id} value={choice} onChange={setChoice} />
        </section>
      )}
      {accepted && (
        <LicenseRows
          systems={picked}
          accepted={accepted}
          checked={checked}
          onChange={setChecked}
        />
      )}
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={() => navigate("/")}>
          {t("firstRun.skip")}
        </Button>
        <Button
          variant="primary"
          busy={busy}
          disabled={!ready}
          onClick={() => void build()}
        >
          {t("build.start")}
        </Button>
      </div>
    </>
  );
}

/** After the first account: is this server fit, and what to build first. */
export function FirstRunPage() {
  const { t } = useTranslation();
  const hosts = live.use((state) => state.hosts);
  const systems = live.use((state) => state.systems);
  const error = live.use((state) => state.error);
  const host = hosts?.find(({ id }) => id === BUILTIN_HOST) ?? hosts?.[0];
  const facts = host?.facts;
  useTitle(t("firstRun.title"));
  return (
    <Pane as="main" className="fixed inset-0 flex">
      <ShortFormLayout
        header={
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-2">
              <span aria-hidden className="flex">
                <BrandLogo className="size-touch" />
              </span>
              <span className="text-large font-strong">{t("app.name")}</span>
            </div>
            <div className="flex flex-col gap-1">
              <h1 className="text-title font-strong">{t("firstRun.title")}</h1>
              <p className="text-fg-dim">{t("firstRun.hint")}</p>
            </div>
          </div>
        }
      >
        {!hosts || !systems ? (
          <Waiting error={error} />
        ) : (
          <>
            <section className="flex flex-col gap-2">
              <SectionHeading
                title={
                  host && host.id !== BUILTIN_HOST
                    ? host.name
                    : t("firstRun.server")
                }
              />
              {facts ? (
                <HostChecks facts={facts} basics />
              ) : hosts.length ? (
                <p role="status">{t("firstRun.checking")}</p>
              ) : (
                <div className="flex flex-col items-start gap-2">
                  <p>{t("firstRun.noHost")}</p>
                  <Button variant="primary" onClick={() => navigate(ADD_HOST)}>
                    {t("hosts.add")}
                  </Button>
                </div>
              )}
              {facts && !facts.kvm.ok && (
                <div className="flex flex-col items-start gap-2">
                  <p>{t("firstRun.noKvm")}</p>
                  <Button onClick={() => navigate(ADD_HOST)}>
                    {t("hosts.add")}
                  </Button>
                </div>
              )}
            </section>
            {host && facts ? (
              <SystemChoice host={host} systems={systems} />
            ) : (
              <div className="flex justify-end">
                <Button variant="ghost" onClick={() => navigate("/")}>
                  {t("firstRun.skip")}
                </Button>
              </div>
            )}
          </>
        )}
      </ShortFormLayout>
    </Pane>
  );
}
