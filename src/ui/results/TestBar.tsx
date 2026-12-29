import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/button";
import { DownloadIcon, PinIcon } from "@/components/icons";
import { ViewTabs } from "@/components/view-tabs";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import { download } from "@/machines/use-machine-actions";
import type { Test } from "@/types/tests";
import { MarkButton } from "./Mark";

export type TestView = "machines" | "screenshots";

/**
 * The row over a test, the same while it runs and after, so nothing jumps when
 * it becomes a result.
 */
export function TestBar({
  test,
  view,
  onView,
  closed,
  canChange,
}: {
  test: Test;
  view: TestView;
  onView: (view: TestView) => void;
  closed: boolean;
  canChange: boolean;
}) {
  const { t } = useTranslation();
  const [pinning, setPinning] = useState(false);
  const pin = async () => {
    setPinning(true);
    try {
      await send("PATCH", `/tests/${test.id}`, { pinned: !test.pinned });
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    setPinning(false);
  };
  const kept = test.pinned
    ? t("results.pinnedHint")
    : test.keptUntil &&
      t("results.until", { date: formatDate(test.keptUntil) });
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-2">
      <ViewTabs
        label={t("results.show")}
        tabs={[
          { id: "machines", label: t("tests.machines") },
          { id: "screenshots", label: t("closed.screenshots") },
        ]}
        value={view}
        onChange={onView}
      />
      {(closed || kept) && (
        <p className="min-w-0 text-fg-dim">
          {[...(closed ? [t("tests.allClosed")] : []), ...(kept ? [kept] : [])]
            .filter(Boolean)
            .join(" | ")}
        </p>
      )}
      <span className="ms-auto flex flex-wrap items-center gap-2">
        <MarkButton
          path={`/tests/${test.id}/mark`}
          mark={test.mark}
          name={test.name}
          canChange={canChange}
        />
        {canChange && (
          <IconButton
            label={t("results.pin")}
            aria-pressed={test.pinned}
            busy={pinning}
            onClick={() => void pin()}
          >
            <PinIcon />
          </IconButton>
        )}
        <Button onClick={() => download(`/api/v1/tests/${test.id}/download`)}>
          <DownloadIcon />
          {t("results.download")}
        </Button>
      </span>
    </div>
  );
}
