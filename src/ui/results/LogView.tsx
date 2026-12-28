import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { CodePreview } from "@/components/pane";
import { ErrorLine } from "@/components/form-row";
import { DownloadIcon } from "@/components/icons";
import { SearchBox } from "@/components/search-box";
import { Select } from "@/components/select";
import { formatTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { download } from "@/machines/use-machine-actions";
import { Waiting } from "@/pages/Waiting";
import { visible } from "@/types/text";
import { useFileUrl } from "./file-url";
import { readLog, type LogLine } from "./log-lines";
import { picked } from "./moment";

/** More of one line than this is not shown, the download has it. */
const MOST_OF_A_LINE = 4000;
/** The most lines that are read, so a huge log can't use up the memory. */
const MOST_LINES = 500_000;
/** How often the view shows what has arrived while a log still loads. */
const SHOW_EVERY_MS = 250;

const COLOR: Record<LogLine["level"], string | undefined> = {
  debug: "text-fg-dim",
  info: undefined,
  warning: "text-warn",
  error: "text-error",
};

interface Loaded {
  url: string;
  lines: LogLine[];
  done: boolean;
  cut: boolean;
}

/** Reads a log as it comes, and yields between pieces so the page stays alive. */
function useLog(url: string) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState<{ url: string; message: string }>();
  useEffect(() => {
    const load = new AbortController();
    const lines: LogLine[] = [];
    let rest = "";
    let shownAt = 0;
    const show = (done: boolean, cut = false) => {
      shownAt = Date.now();
      setLoaded({ url, lines: lines.slice(), done, cut });
    };
    const read = async () => {
      const response = await fetch(url, { signal: load.signal });
      if (!response.ok || !response.body) throw new Error(response.statusText);
      const reader = response.body
        .pipeThrough(new TextDecoderStream())
        .getReader();
      for (;;) {
        const { done, value } = await reader.read();
        rest += value ?? "";
        const end = done ? rest.length : rest.lastIndexOf("\n") + 1;
        for (const line of readLog(rest.slice(0, end))) lines.push(line);
        rest = rest.slice(end);
        if (lines.length >= MOST_LINES) {
          void reader.cancel();
          lines.length = MOST_LINES;
          return show(true, true);
        }
        if (done) return show(true);
        if (Date.now() - shownAt > SHOW_EVERY_MS) show(false);
      }
    };
    read().catch((problem: Error) => {
      if (!load.signal.aborted) setError({ url, message: problem.message });
    });
    return () => load.abort();
  }, [url]);
  return {
    log: loaded?.url === url ? loaded : undefined,
    error: error?.url === url ? error.message : null,
  };
}

/**
 * The lines of one kept log. Everything in it comes from a machine, so it is
 * shown as plain text with control characters made visible.
 */
export function LogView({
  id,
  machine,
  name,
}: {
  id: string;
  machine: string;
  name: string;
}) {
  const { t } = useTranslation();
  const url = useFileUrl()(id);
  const { log, error } = useLog(url);
  const [search, setSearch] = useState("");
  const [level, setLevel] = useState("all");
  const [source, setSource] = useState("all");
  const [marked, setMarked] = useState<LogLine | null>(null);
  const box = useRef<HTMLPreElement>(null);

  const sources = useMemo(
    () => [...new Set(log?.lines.map((line) => line.source))].sort(),
    [log],
  );
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (log?.lines ?? []).filter(
      (line) =>
        (level === "all" ||
          line.level === "error" ||
          (level === "warning" && line.level === "warning")) &&
        (source === "all" || line.source === source) &&
        (!needle || line.text.toLowerCase().includes(needle)),
    );
  }, [log, search, level, source]);

  const rows = useVirtualizer({
    count: shown.length,
    getScrollElement: () => box.current,
    estimateSize: () => 20,
    overscan: 30,
  });

  // A time picked in the timeline: the first line from then on.
  const { machine: of, at, turn } = picked.use((state) => state);
  const jumped = useRef(0);
  useEffect(() => {
    if (!at || of !== machine || turn === jumped.current || !log?.done) return;
    jumped.current = turn;
    const from = shown.findIndex(
      (line) => line.at !== undefined && line.at >= at,
    );
    const place = from < 0 ? shown.length - 1 : from;
    setMarked(shown[place] ?? null);
    rows.scrollToIndex(place, { align: "start" });
  }, [of, at, turn, log, shown, rows, machine]);

  return (
    <div className="flex h-full min-h-side-list flex-col gap-2">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <SearchBox
          className="min-w-short-field flex-1"
          value={search}
          onChange={setSearch}
          label={t("logs.search")}
        />
        <Select
          className="w-auto"
          aria-label={t("logs.level")}
          value={level}
          onValueChange={setLevel}
          options={[
            { value: "all", label: t("logs.all") },
            { value: "warning", label: t("logs.problems") },
            { value: "error", label: t("logs.errors") },
          ]}
        />
        {sources.length > 1 && (
          <Select
            className="w-auto"
            aria-label={t("logs.source")}
            value={source}
            onValueChange={setSource}
            options={[
              { value: "all", label: t("logs.allSources") },
              ...sources.map((value) => ({ value, label: visible(value) })),
            ]}
          />
        )}
        <IconButton label={t("logs.download")} onClick={() => download(url)}>
          <DownloadIcon />
        </IconButton>
      </div>
      {error && <ErrorLine>{error}</ErrorLine>}
      {log && (
        <p role="status" className="shrink-0 text-small text-fg-dim">
          {[
            t("logs.lines", { count: shown.length }),
            ...(log.done ? [] : [t("common.loading")]),
            ...(log.cut ? [t("logs.cut")] : []),
          ].join(" | ")}
        </p>
      )}
      {!log ? (
        !error && <Waiting error={null} />
      ) : !shown.length && log.done ? (
        <EmptyState title={t("logs.empty")} />
      ) : (
        <CodePreview
          ref={box}
          role="log"
          aria-live="off"
          aria-label={t("logs.label", { name })}
          data-slot="log-lines"
          className="max-h-none min-h-0 flex-1 p-2"
        >
          <div
            className="relative w-full"
            style={{ height: rows.getTotalSize() }}
          >
            {rows.getVirtualItems().map((item) => {
              const line = shown[item.index]!;
              return (
                <div
                  key={item.index}
                  ref={rows.measureElement}
                  data-index={item.index}
                  className={cn(
                    "absolute inset-x-0 top-0 whitespace-pre-wrap break-all",
                    COLOR[line.level],
                    line === marked && "font-strong underline",
                  )}
                  style={{ transform: `translateY(${item.start}px)` }}
                >
                  {line.at && `${formatTime(line.at)} `}
                  {visible(
                    `${line.source}: ${line.text.slice(0, MOST_OF_A_LINE)}`,
                  )}
                </div>
              );
            })}
          </div>
        </CodePreview>
      )}
    </div>
  );
}
