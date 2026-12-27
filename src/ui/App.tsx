import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { BrandLogo } from "@/components/brand-logo";
import { ErrorLine } from "@/components/form-row";
import { ShortFormLayout } from "@/components/layouts/layouts";
import { SectionCard } from "@/components/section-card";
import { followEvents, get } from "@/lib/api";
import { Host, pageOf } from "@/types/api";

function useHosts() {
  const [hosts, setHosts] = useState<Host[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [online, setOnline] = useState(true);

  useEffect(() => {
    let load = new AbortController();
    const stop = followEvents({
      onOnline: setOnline,
      onReset() {
        load.abort();
        load = new AbortController();
        const { signal } = load;
        get("/hosts?limit=200", pageOf(Host), signal).then(
          ({ items }) => {
            setHosts(items);
            setError(null);
          },
          (problem: Error) => {
            if (!signal.aborted) setError(problem.message);
          },
        );
      },
      on: {
        "host.changed": (host) =>
          setHosts(
            (all) =>
              all &&
              [...all.filter(({ id }) => id !== host.id), host].sort((a, b) =>
                a.id < b.id ? -1 : 1,
              ),
          ),
      },
    });
    return () => {
      load.abort();
      stop();
    };
  }, []);

  return { hosts, error, online };
}

function HostRow({ host }: { host: Host }) {
  const { t } = useTranslation();
  const { facts } = host;
  const details = facts && [
    t("hosts.cores", { count: facts.cpu.cores }),
    t("hosts.memory", { gb: Math.round(facts.memoryMb / 1024) }),
    t("hosts.systems", { count: host.systems.length }),
    ...(facts.fake ? [t("hosts.fake")] : []),
  ];
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h3 className="font-strong">{host.name}</h3>
      <p>{t(`hosts.state.${host.state}`)}</p>
      {details && (
        <p className="w-full text-small text-fg-dim">{details.join(" | ")}</p>
      )}
    </li>
  );
}

export function App() {
  const { t } = useTranslation();
  const { hosts, error, online } = useHosts();
  return (
    <main className="flex h-full flex-col">
      <ShortFormLayout
        header={
          <div className="flex items-center gap-2">
            <span aria-hidden className="flex">
              <BrandLogo />
            </span>
            <h1 className="text-large font-strong">{t("app.name")}</h1>
          </div>
        }
      >
        <SectionCard title={t("hosts.title")}>
          <div role="status" className="empty:hidden">
            {!online && <p>{t("hosts.offline")}</p>}
            {online && !hosts && !error && <p>{t("hosts.loading")}</p>}
          </div>
          {error && (
            <ErrorLine>{t("hosts.failed", { message: error })}</ErrorLine>
          )}
          {hosts && (
            <ul className="flex flex-col gap-3">
              {hosts.map((host) => (
                <HostRow key={host.id} host={host} />
              ))}
            </ul>
          )}
        </SectionCard>
      </ShortFormLayout>
    </main>
  );
}
