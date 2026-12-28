import { useTranslation } from "react-i18next";
import { useLoad } from "@/data/use-load";
import type { ShownFile } from "@/results/files";
import { ChangePage, Compared } from "@/types/changes";
import type { Machine } from "@/types/tests";
import { ChangeRow } from "./ChangeRow";

/** More than this is for the download, not for one page. */
const MOST = 50;

export interface ChangeSide {
  machine: Machine;
  files: ShownFile[];
  name: string;
}

/** What an app added, not what its uninstaller left. */
const listOf = ({ machine, files }: ChangeSide) =>
  files.findLast(
    (file) =>
      file.machine === machine.id &&
      file.kind === "changes" &&
      file.moment !== "uninstalled",
  );

function Part({
  path,
  compared,
  name,
}: {
  path: string;
  compared: Compared;
  name: string;
}) {
  const { t } = useTranslation();
  const { data, error } = useLoad(
    `${path}&compared=${compared}&limit=${MOST}`,
    ChangePage,
  );
  if (error) return <p className="text-error">{error}</p>;
  if (!data?.count) {
    return compared === "new" && data ? (
      <p className="text-fg-dim">{t("changes.compare.nothingNew")}</p>
    ) : null;
  }
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h4 className="text-fg-dim">
        {t(`changes.compare.${compared}`, { name, count: data.count })}
      </h4>
      <ul className="flex min-w-0 flex-col">
        {data.entries.map((entry, at) => (
          <li key={at} className="flex min-w-0 flex-col px-3">
            {entry.section !== data.entries[at - 1]?.section && (
              <p className="pt-1 text-small font-strong">
                {t(`changes.section.${entry.section}`)}
              </p>
            )}
            <ChangeRow entry={entry} />
          </li>
        ))}
      </ul>
      {data.count > MOST && (
        <p className="text-small text-fg-dim">
          {t("changes.compare.more", { count: data.count - MOST })}
        </p>
      )}
    </div>
  );
}

/** What a newer version of an app leaves on a system and an older did not. */
export function ChangesDiff({ sides }: { sides: [ChangeSide, ChangeSide] }) {
  const { t } = useTranslation();
  const [older, newer] = [...sides].sort((a, b) =>
    a.machine.createdAt.localeCompare(b.machine.createdAt),
  ) as [ChangeSide, ChangeSide];
  const [before, after] = [listOf(older), listOf(newer)];
  if (!before && !after) return null;
  return (
    <div className="flex flex-col gap-2" data-slot="changes-diff">
      <h3 className="font-strong">{t("changes.title")}</h3>
      {before && after ? (
        Compared.options.map((compared) => (
          <Part
            key={compared}
            path={`/artifacts/${after.id}/changes?against=${before.id}`}
            compared={compared}
            name={(compared === "gone" ? older : newer).name}
          />
        ))
      ) : (
        <p className="text-fg-dim">
          {t("changes.compare.missing", {
            name: (before ? newer : older).name,
          })}
        </p>
      )}
    </div>
  );
}
