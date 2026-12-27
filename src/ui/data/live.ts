import { createStore } from "@/data/store";
import { refreshSession } from "@/data/session";
import { followEvents, get } from "@/lib/api";
import {
  Host,
  pageOf,
  serverEvents,
  type ServerEvent,
  type ServerEventData,
} from "@/types/api";
import {
  SystemOffer,
  Test,
  type Machine,
  type OperationNews,
} from "@/types/tests";

/**
 * What the whole app shows and keeps current from one event stream: tests,
 * systems, hosts (admins only) and the jobs seen running.
 */
interface Live {
  /** Whether the server can be reached. */
  online: boolean;
  error: string | null;
  tests: Test[] | null;
  systems: SystemOffer[] | null;
  hosts: Host[] | null;
  /** Running operations seen since the app opened. */
  jobs: OperationNews[];
}

const EMPTY: Live = {
  online: true,
  error: null,
  tests: null,
  systems: null,
  hosts: null,
  jobs: [],
};

export const live = createStore<Live>(EMPTY);

type Handler = (data: unknown) => void;
const handlers = new Map<ServerEvent | "reset", Set<Handler>>();

/** Hears about one kind of news. "reset" means everything may have changed. */
export function onServerEvent<E extends ServerEvent | "reset">(
  name: E,
  handler: (data: E extends ServerEvent ? ServerEventData<E> : null) => void,
): () => void {
  const set = handlers.get(name) ?? new Set<Handler>();
  handlers.set(name, set);
  set.add(handler as Handler);
  return () => void set.delete(handler as Handler);
}

const byId = <T extends { id: string }>(all: T[], one: T) => [
  ...all.filter(({ id }) => id !== one.id),
  one,
];
const without = <T extends { id: string }>(all: T[], id: string) =>
  all.filter((item) => item.id !== id);
const newestFirst = (tests: Test[]) =>
  tests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
const sorted = <T extends { id: string }>(all: T[]) =>
  all.sort((a, b) => a.id.localeCompare(b.id));

function changeMachine(test: string, change: (all: Machine[]) => Machine[]) {
  live.set(({ tests }) => ({
    tests:
      tests?.map((one) =>
        one.id === test ? { ...one, machines: change(one.machines) } : one,
      ) ?? null,
  }));
}

const apply: {
  [E in ServerEvent]?: (data: ServerEventData<E>) => void;
} = {
  "test.changed": (test) => {
    const known = live.get().tests?.find(({ id }) => id === test.id);
    if (known) {
      live.set(({ tests }) => ({
        tests: tests!.map((one) =>
          one.id === test.id ? { ...test, machines: one.machines } : one,
        ),
      }));
    } else {
      // A test that is new here comes without its machines.
      void get(`/tests/${test.id}`, Test).then(
        (full) =>
          live.set(({ tests }) => ({
            tests: newestFirst(byId(tests ?? [], full)),
          })),
        () => {},
      );
    }
  },
  "test.deleted": ({ id }) =>
    live.set(({ tests }) => ({ tests: tests && without(tests, id) })),
  "machine.changed": (machine) =>
    changeMachine(machine.test, (all) =>
      all.some(({ id }) => id === machine.id)
        ? all.map((one) => (one.id === machine.id ? machine : one))
        : [...all, machine],
    ),
  "machine.progress": ({ id, test, progress }) =>
    changeMachine(test, (all) =>
      all.map((one) => (one.id === id ? { ...one, progress } : one)),
    ),
  "operation.changed": (operation) =>
    live.set(({ jobs }) => ({
      jobs:
        operation.state === "running"
          ? byId(jobs, operation)
          : without(jobs, operation.id),
    })),
  "system.changed": (system) =>
    live.set(({ systems }) => ({
      systems: systems && sorted(byId(systems, system)),
    })),
  "system.removed": ({ id }) =>
    live.set(({ systems }) => ({ systems: systems && without(systems, id) })),
  "host.changed": (host) =>
    live.set(({ hosts }) => ({ hosts: hosts && sorted(byId(hosts, host)) })),
  "host.removed": ({ id }) =>
    live.set(({ hosts }) => ({ hosts: hosts && without(hosts, id) })),
};

function dispatch(name: ServerEvent | "reset", data: unknown) {
  if (name !== "reset") (apply[name] as Handler | undefined)?.(data);
  for (const handler of handlers.get(name) ?? []) handler(data);
}

/** Follows the server while somebody is signed in. */
export function startLive(admin: boolean): () => void {
  let load = new AbortController();
  /** News that came while loading, applied on top of what was loaded. */
  let waiting: [ServerEvent, unknown][] | null = [];
  live.set(EMPTY);

  const reload = async () => {
    load.abort();
    load = new AbortController();
    const { signal } = load;
    waiting ??= [];
    try {
      const tests = pageOf(Test);
      const [open, latest, systems, hosts] = await Promise.all([
        get("/tests?open=true&limit=200", tests, signal),
        get("/tests?limit=200", tests, signal),
        get("/systems?limit=200", pageOf(SystemOffer), signal),
        admin ? get("/hosts?limit=200", pageOf(Host), signal) : null,
      ]);
      const all = new Map(
        [...latest.items, ...open.items].map((test) => [test.id, test]),
      );
      live.set({
        error: null,
        tests: newestFirst([...all.values()]),
        systems: systems.items,
        hosts: hosts?.items ?? null,
        jobs: [],
      });
    } catch (problem) {
      if (signal.aborted) return;
      live.set({ error: (problem as Error).message });
    }
    const queued = waiting ?? [];
    waiting = null;
    for (const [name, data] of queued) dispatch(name, data);
  };

  const names = Object.keys(serverEvents) as ServerEvent[];
  const stop = followEvents({
    onReset() {
      // A role can change while the stream was down.
      void refreshSession();
      dispatch("reset", null);
      void reload();
    },
    onOnline(online) {
      live.set({ online });
      // The stream also ends when the session does.
      if (!online) void refreshSession();
    },
    on: Object.fromEntries(
      names.map((name) => [
        name,
        (data: unknown) => {
          if (waiting) waiting.push([name, data]);
          else dispatch(name, data);
        },
      ]),
    ),
  });
  return () => {
    load.abort();
    stop();
    live.set(EMPTY);
  };
}
