import { useDeferredValue, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { DownloadIcon } from "@/components/icons";
import { SearchBox } from "@/components/search-box";
import { Select } from "@/components/select";
import { useLoad } from "@/data/use-load";
import { formatDuration, formatTime } from "@/lib/format";
import { download } from "@/machines/use-machine-actions";
import { VirtualList } from "@/network/VirtualList";
import { Waiting } from "@/pages/Waiting";
import { useFileUrl } from "@/results/file-url";
import type { ShownFile } from "@/results/files";
import { ChangeMark, ChangePage } from "@/types/changes";
import { useChangeRows } from "./use-change-rows";
import { sentences } from "./words";

/** What programs open is named in the first sentences, up to this many. */
const NAMED_TYPES = 5;

/** What changed on a machine, for each time somebody or something looked. */
export function ChangesView({
  files,
  action,
  empty,
}: {
  /** The lists of one machine, the oldest first. */
  files: ShownFile[];
  /** A button to look again. */
  action?: ReactNode;
  empty: ReactNode;
}) {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState<string | null>(null);
  const file = files.find(({ id }) => id === chosen) ?? files.at(-1);
  const bar = (action || files.length > 1) && (
    <div className="flex flex-wrap items-center gap-2">
      {action}
      {files.length > 1 && (
        <Select
          aria-label={t("changes.which")}
          value={file?.id}
          onValueChange={setChosen}
          options={files.map((one) => ({
            value: one.id,
            label: t(
              one.moment === "installed" || one.moment === "uninstalled"
                ? `changes.at.${one.moment}`
                : "changes.at.asked",
              { time: formatTime(one.at) },
            ),
          }))}
        />
      )}
    </div>
  );
  if (!file) {
    return (
      <div className="flex h-full flex-col gap-3 overflow-y-auto p-3">
        {bar}
        {empty}
      </div>
    );
  }
  return <OneList key={file.id} file={file} bar={bar} />;
}

function OneList({ file, bar }: { file: ShownFile; bar: ReactNode }) {
  const { t } = useTranslation();
  const url = `${useFileUrl()(file.id)}/changes`;
  const base = url.replace(/^\/api\/v1/, "");
  const [q, setQ] = useState("");
  const [mark, setMark] = useState<ChangeMark | null>(null);
  const [hidden, setHidden] = useState(false);
  const words = useDeferredValue(q.trim());
  const { data, error } = useLoad(
    `${base}?section=handlers&change=added&limit=${NAMED_TYPES}`,
    ChangePage,
  );
  const { rows, ready, failed } = useChangeRows(base, {
    q: words,
    mark,
    hidden,
  });
  if (!data) {
    return (
      <div className="flex flex-col gap-3 p-3">
        {bar}
        <Waiting error={error} />
      </div>
    );
  }
  const { summary } = data;
  const left = file.moment === "uninstalled";
  const about = sentences(
    t,
    summary,
    data.entries.map(({ name }) => name),
    left,
  );
  const ignored = Object.values(summary.hidden).reduce((a, b) => a + b, 0);
  const marks = ChangeMark.options.filter((one) => summary.marks[one]);
  const searching = q !== "" || mark !== null;
  const header = (
    <div className="flex flex-col gap-3 p-3">
      {bar}
      <div className="flex flex-col gap-1" data-slot="change-summary">
        {about.length === 0 ? (
          <p className="font-strong">
            {t(left ? "changes.nothingLeft" : "changes.nothing")}
          </p>
        ) : (
          about.map((text) => (
            <p key={text} className="break-words">
              {text}
            </p>
          ))
        )}
        <p className="text-small text-fg-dim">
          {t("changes.info", { took: formatDuration(summary.tookMs) })}
        </p>
        {summary.truncated && (
          <p className="text-small text-warn">{t("changes.truncated")}</p>
        )}
      </div>
      {marks.length > 0 && (
        <div
          role="group"
          aria-label={t("changes.look")}
          className="flex flex-col gap-1"
        >
          <p className="text-small text-fg-dim">{t("changes.look")}</p>
          <div className="flex flex-wrap gap-2">
            {marks.map((one) => (
              <Button
                key={one}
                aria-pressed={mark === one}
                onClick={() => setMark(mark === one ? null : one)}
              >
                {t(`changes.mark.${one}`)}
                <span className="text-small text-fg-dim">
                  {summary.marks[one]}
                </span>
              </Button>
            ))}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <SearchBox
          value={q}
          onChange={setQ}
          placeholder={t("changes.search")}
        />
        {(["json", "csv"] as const).map((format) => (
          <Button
            key={format}
            onClick={() => download(`${url}/download?format=${format}`)}
          >
            <DownloadIcon />
            {t(`changes.download.${format}`)}
          </Button>
        ))}
        {ignored > 0 && (
          <Button
            variant="ghost"
            aria-pressed={hidden}
            onClick={() => setHidden(!hidden)}
          >
            {t(hidden ? "changes.hide" : "changes.show", { count: ignored })}
          </Button>
        )}
      </div>
      {ignored > 0 && (
        <p className="text-small text-fg-dim">{t("changes.hiddenHint")}</p>
      )}
      {failed && (
        <p role="alert" className="text-error">
          {t("changes.notLoaded")}
        </p>
      )}
    </div>
  );
  return (
    <VirtualList
      label={t("changes.title")}
      header={header}
      rows={rows}
      empty={
        ready && searching ? <EmptyState title={t("changes.noMatch")} /> : null
      }
    />
  );
}
