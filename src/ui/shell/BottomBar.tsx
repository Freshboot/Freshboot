import { useTranslation } from "react-i18next";
import { BarMenu, BarMenuEntry, BarMenuLabel } from "@/components/bar-menu";
import { BarButton } from "@/components/frame-kit";
import { Meter } from "@/components/meter";
import { StatusBar, StatusBarItem } from "@/components/pane";
import { Popover, PopoverTrigger } from "@/components/popover";
import { StatusDot } from "@/components/status";
import { uploadJobs } from "@/data/add-build";
import { live } from "@/data/live";
import { formatSize } from "@/lib/format";
import { isOpen } from "@/lib/machines";

/** The memory in use across connected hosts, or null when none said. */
function useMemoryUsed(): number | null {
  const hosts = live.use((state) => state.hosts);
  let total = 0;
  let free = 0;
  for (const host of hosts ?? []) {
    if (host.state !== "connected" || !host.facts || !host.health) continue;
    total += host.facts.memoryMb;
    free += host.health.memoryFreeMb;
  }
  return total ? Math.round((100 * (total - free)) / total) : null;
}

interface Job {
  id: string;
  title: string;
  detail: string;
  percent: number | null;
}

/** Uploads, downloads, system builds and what machines are busy with. */
function useJobs(): Job[] {
  const { t } = useTranslation();
  const systems = live.use((state) => state.systems);
  const tests = live.use((state) => state.tests);
  const jobs = live.use((state) => state.jobs);
  const fetching = live.use((state) => state.fetching);
  const uploads = uploadJobs.use((state) => state.jobs);
  const machines = (tests ?? []).flatMap((test) =>
    test.machines.map((machine) => ({ test, machine })),
  );
  return [
    ...uploads.map((upload) => ({
      id: upload.id,
      title: t("jobs.uploading", { name: upload.name }),
      detail: `${upload.percent}%`,
      percent: upload.percent,
    })),
    ...fetching.map(({ id, app, progress }) => {
      const percent = progress?.total
        ? Math.round((100 * progress.done) / progress.total)
        : null;
      return {
        id,
        title: t("jobs.downloading", { name: app.name }),
        detail: progress ? formatSize(progress.done) : "",
        percent,
      };
    }),
    ...(systems ?? []).flatMap((system) =>
      system.hosts.flatMap((host) =>
        host.build
          ? [
              {
                id: `${system.id}:${host.id}`,
                title: t("jobs.building", { system: system.name }),
                detail: `${host.name} | ${host.build.step}`,
                percent: host.build.percent ?? null,
              },
            ]
          : [],
      ),
    ),
    ...jobs.map((job) => {
      const found = machines.find(({ machine }) => machine.id === job.machine);
      return {
        id: job.id,
        title: t(`jobs.kind.${job.kind}`),
        detail: found
          ? `${found.machine.system.name} | ${found.test.name}`
          : job.subject,
        percent: null,
      };
    }),
  ];
}

export function BottomBar() {
  const { t } = useTranslation();
  const tests = live.use((state) => state.tests);
  const online = live.use((state) => state.online);
  const memory = useMemoryUsed();
  const jobs = useJobs();
  const open = tests?.flatMap((test) => test.machines.filter(isOpen)).length;
  return (
    <StatusBar aria-label={t("frame.statusBar")}>
      <StatusBarItem>
        <StatusDot tone={!online ? "bad" : open ? "ok" : "idle"} />
        {!online
          ? t("frame.offlineShort")
          : open === undefined
            ? t("frame.machinesUnknown")
            : t("frame.machinesOpen", { count: open })}
      </StatusBarItem>
      {memory !== null && (
        <StatusBarItem>
          <span>{t("frame.hostMemory")}</span>
          <Meter percent={memory} className="w-touch" />
          <span>{memory}%</span>
        </StatusBarItem>
      )}
      <span className="ms-auto flex h-full">
        <Popover>
          <PopoverTrigger asChild>
            <BarButton>
              {jobs.length
                ? t("jobs.count", { count: jobs.length })
                : t("jobs.title")}
            </BarButton>
          </PopoverTrigger>
          <BarMenu label={t("jobs.title")} align="end" wide>
            <BarMenuLabel>{t("jobs.title")}</BarMenuLabel>
            {jobs.map((job) => (
              <BarMenuEntry
                key={job.id}
                title={job.title}
                detail={job.detail}
                progress={
                  job.percent !== null && (
                    <Meter percent={job.percent} fill="accent" />
                  )
                }
              />
            ))}
            {!jobs.length && (
              <p className="px-2 py-1 text-fg-dim">{t("jobs.none")}</p>
            )}
          </BarMenu>
        </Popover>
      </span>
    </StatusBar>
  );
}
