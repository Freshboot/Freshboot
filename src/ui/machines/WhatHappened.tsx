import { useTranslation } from "react-i18next";
import { CodePreview } from "@/components/pane";
import type { MachineLook } from "@/lib/machines";
import { visible } from "@/types/text";

/** What to know before reading the log: why, and the lines that say the most. */
export function WhatHappened({
  machine: { state, failure },
}: {
  machine: Pick<MachineLook, "state" | "failure">;
}) {
  const { t } = useTranslation();
  const told =
    state.state === "closed" ? failure : "details" in state ? state : null;
  if (!told?.details?.length) return null;
  return (
    <div className="flex shrink-0 flex-col gap-2">
      {told.message && <p className="break-words">{told.message}</p>}
      <CodePreview
        aria-label={t("logs.telling")}
        className="max-h-list whitespace-pre-wrap break-words"
      >
        {told.details.map(visible).join("\n")}
      </CodePreview>
    </div>
  );
}
