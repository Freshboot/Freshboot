import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CodePreview } from "@/components/pane";
import { get, RequestFailed } from "@/lib/api";
import { SystemLog } from "@/types/systems";
import { logPath } from "./api";

const EVERY_MS = 2000;
/** The newest part is kept, a build writes a lot. */
const KEPT = 100_000;

/** The log of the last build, following it while it runs. Null while it loads,
 * false when nothing was ever built. */
function useLog(host: string, system: string, running: boolean) {
  const [text, setText] = useState<string | null>(null);
  const [none, setNone] = useState(false);
  const next = useRef(0);
  useEffect(() => {
    const load = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      let more = false;
      try {
        const asked = next.current;
        const part = await get(
          logPath(host, system, asked),
          SystemLog,
          load.signal,
        );
        next.current = part.next;
        setNone(false);
        more = part.next > asked && part.text.length > 0;
        setText((old) =>
          ((part.from < asked ? "" : (old ?? "")) + part.text).slice(-KEPT),
        );
      } catch (problem) {
        // A host that is away is asked again.
        if (load.signal.aborted) return;
        setNone(problem instanceof RequestFailed && problem.status === 404);
      }
      if (load.signal.aborted) return;
      if (running) timer = setTimeout(() => void read(), EVERY_MS);
      else if (more) void read();
    };
    void read();
    return () => {
      load.abort();
      clearTimeout(timer);
    };
  }, [host, system, running]);
  return none ? false : text;
}

export function BuildLog({
  host,
  system,
  running,
}: {
  host: string;
  system: string;
  running: boolean;
}) {
  const { t } = useTranslation();
  const text = useLog(host, system, running);
  const ref = useRef<HTMLPreElement>(null);
  /** It stays at the end until somebody scrolls up. */
  const follow = useRef(true);
  useEffect(() => {
    const box = ref.current;
    if (box && follow.current) box.scrollTop = box.scrollHeight;
  }, [text]);
  if (text === false) return null;
  return (
    <div className="flex flex-col gap-1">
      <h3 className="font-strong">{t("build.log")}</h3>
      <CodePreview
        ref={ref}
        role="log"
        aria-live="off"
        aria-label={t("build.log")}
        onScroll={({ currentTarget: box }) => {
          follow.current =
            box.scrollHeight - box.scrollTop - box.clientHeight < 8;
        }}
        className="whitespace-pre-wrap break-all"
      >
        {text === null ? t("common.loading") : text || t("build.noLog")}
      </CodePreview>
    </div>
  );
}
