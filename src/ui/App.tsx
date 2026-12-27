import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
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
    <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-border py-3">
      <h3 className="font-medium">{host.name}</h3>
      <p>{t(`hosts.state.${host.state}`)}</p>
      {details && (
        <p className="w-full text-sm text-muted-foreground">
          {details.join(" | ")}
        </p>
      )}
    </li>
  );
}

export function App() {
  const { t } = useTranslation();
  const { hosts, error, online } = useHosts();
  return (
    <main className="mx-auto min-h-dvh max-w-2xl px-4 py-8 text-foreground">
      <h1 className="mb-6 text-xl font-semibold">{t("app.name")}</h1>
      <h2 className="mb-2 font-semibold">{t("hosts.title")}</h2>
      <div role="status">
        {!online && <p>{t("hosts.offline")}</p>}
        {online && !hosts && !error && <p>{t("hosts.loading")}</p>}
      </div>
      {error && <p role="alert">{t("hosts.failed", { message: error })}</p>}
      {hosts && (
        <ul>
          {hosts.map((host) => (
            <HostRow key={host.id} host={host} />
          ))}
        </ul>
      )}
    </main>
  );
}
