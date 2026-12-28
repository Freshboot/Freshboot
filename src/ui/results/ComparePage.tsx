import { useTranslation } from "react-i18next";
import { ChangesDiff } from "@/changes/ChangesDiff";
import { Button } from "@/components/button";
import { ChecklistIcon } from "@/components/icons";
import { SystemIcon } from "@/components/system-icon";
import { useLoad } from "@/data/use-load";
import { formatTime } from "@/lib/format";
import { navigate } from "@/lib/router";
import { dateTime } from "@/lib/time";
import { artifactUrl } from "@/machines/use-machine-actions";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import { Test, type Machine } from "@/types/tests";
import { momentName, useFiles, type ShownFile } from "./files";
import { MarkBadge } from "./Mark";
import { appOf } from "./app-of";
import { rowsOf } from "./rows";
import { SiteDiff } from "./SiteDiff";

function useSide(id: string) {
  const { data, error } = useLoad(`/tests/${id}`, Test, ["test.changed"]);
  const { files } = useFiles(id);
  return { test: data, files, error };
}

function Heading({ test }: { test: Test }) {
  const { t } = useTranslation();
  const app = appOf(test);
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <Button
        variant="link"
        className="max-w-full"
        onClick={() => navigate(`/tests/${test.id}`)}
      >
        <span className="truncate">{test.name}</span>
      </Button>
      <p className="break-words">
        {app && `${app.name} ${app.version ?? `#${app.build}`}`}
      </p>
      <p className="text-small text-fg-dim">
        {[test.ownerName ?? t("about.unknown"), dateTime(test.createdAt)].join(
          " | ",
        )}
      </p>
      <MarkBadge mark={test.mark} />
      {test.mark?.comment && (
        <p className="whitespace-pre-wrap break-words">{test.mark.comment}</p>
      )}
    </div>
  );
}

/** One machine of one side: how it went. */
function Result({ machine }: { machine: Machine | undefined }) {
  const { t } = useTranslation();
  if (!machine) {
    return <p className="text-fg-dim">{t("compare.notTested")}</p>;
  }
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <MarkBadge mark={machine.mark} />
      {machine.failure && (
        <p className="break-words text-warn">{machine.failure.message}</p>
      )}
      {machine.mark?.comment && (
        <p className="whitespace-pre-wrap break-words">
          {machine.mark.comment}
        </p>
      )}
      <Button onClick={() => navigate(`/tests/${machine.test}/${machine.id}`)}>
        {t("compare.open")}
      </Button>
    </div>
  );
}

function Pictures({
  files,
  name,
}: {
  files: ShownFile[] | undefined;
  name: string;
}) {
  const { t } = useTranslation();
  if (!files?.length) {
    return <p className="text-fg-dim">{t("compare.noPicture")}</p>;
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {files.map((file) => (
        <figure key={file.id} className="flex min-w-0 flex-col gap-1">
          <a
            href={artifactUrl(file.id)}
            target="_blank"
            rel="noreferrer"
            className="flex aspect-video w-full items-center justify-center overflow-hidden"
          >
            <img
              src={artifactUrl(file.id)}
              alt={t("shots.of", { name, moment: momentName(t, file) })}
              loading="lazy"
              className="h-full w-full object-contain"
            />
          </a>
          <figcaption className="text-small text-fg-dim">
            {formatTime(file.at)}
          </figcaption>
        </figure>
      ))}
    </div>
  );
}

/** Two tests of the same app side by side, system by system. */
export function ComparePage({ a, b }: { a: string; b: string }) {
  const { t } = useTranslation();
  const left = useSide(a);
  const right = useSide(b);
  const crumbs = [
    {
      label: t("nav.results"),
      path: "/results",
      icon: <ChecklistIcon />,
    },
    { label: t("compare.title") },
  ];
  if (!left.test || !right.test) {
    return (
      <Page crumbs={crumbs} docs="results">
        <Waiting error={left.error ?? right.error} />
      </Page>
    );
  }
  const sides = [left, right].map((side) => ({
    test: side.test!,
    files: side.files ?? [],
  }));
  // The systems of both, a system opened twice comes twice.
  const slots = new Map<string, (Machine | undefined)[]>();
  sides.forEach(({ test }, side) => {
    const seen = new Map<string, number>();
    for (const machine of test.machines) {
      const nth = seen.get(machine.system.id) ?? 0;
      seen.set(machine.system.id, nth + 1);
      const key = `${machine.system.id}:${nth}`;
      const pair = slots.get(key) ?? [undefined, undefined];
      pair[side] = machine;
      slots.set(key, pair);
    }
  });

  return (
    <Page crumbs={crumbs} docs="results">
      <div
        data-slot="compare"
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3"
      >
        <div className="grid grid-cols-2 gap-3">
          {sides.map(({ test }) => (
            <Heading key={test.id} test={test} />
          ))}
        </div>
        {[...slots].map(([key, pair]) => {
          const system = (pair[0] ?? pair[1])!.system;
          const files = sides.flatMap(({ files }, side) =>
            files.filter((file) => file.machine === pair[side]?.id),
          );
          return (
            <section key={key} className="flex flex-col gap-2">
              <h2 className="flex items-center gap-2 text-normal font-strong">
                <SystemIcon system={system} />
                {system.name}
              </h2>
              <div className="grid grid-cols-2 gap-3">
                {pair.map((machine, side) => (
                  <Result key={side} machine={machine} />
                ))}
              </div>
              {rowsOf(t, files).map((row) => (
                <div key={row.key} className="flex flex-col gap-1">
                  <h3 className="text-fg-dim">{row.label}</h3>
                  <div className="grid grid-cols-2 gap-3">
                    {pair.map((machine, side) => (
                      <Pictures
                        key={side}
                        files={machine && row.pictures.get(machine.id)}
                        name={`${system.name}, ${sides[side]!.test.name}`}
                      />
                    ))}
                  </div>
                </div>
              ))}
              {pair[0] && pair[1] && (
                <ChangesDiff
                  sides={[
                    {
                      machine: pair[0],
                      files: sides[0]!.files,
                      name: sides[0]!.test.name,
                    },
                    {
                      machine: pair[1],
                      files: sides[1]!.files,
                      name: sides[1]!.test.name,
                    },
                  ]}
                />
              )}
            </section>
          );
        })}
        <SiteDiff tests={[sides[0]!.test, sides[1]!.test]} />
      </div>
    </Page>
  );
}
