import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine } from "@/components/form-row";
import { SearchIcon } from "@/components/icons";
import { errorText } from "@/lib/errors";
import { act, operationProblem } from "@/machines/send-files";
import { Waiting } from "@/pages/Waiting";
import { filesOf, useFiles } from "@/results/files";
import type { Machine } from "@/types/tests";
import { ChangesView } from "./ChangesView";

/** What an app changed on a machine, and a way to look now while it runs. */
export function MachineChanges({
  machine,
  canLook,
}: {
  machine: Machine;
  canLook: boolean;
}) {
  const { t } = useTranslation();
  const { files, error } = useFiles(machine.test);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const look = async () => {
    setBusy(true);
    setFailed(null);
    try {
      setFailed(operationProblem(t, await act(machine.id, "changes")));
    } catch (problem) {
      setFailed(errorText(t, problem));
    }
    setBusy(false);
  };
  if (!files) return <Waiting error={error} />;
  const lists = filesOf(files, machine.id, "changes");
  return (
    <ChangesView
      // A new list is what somebody waits for.
      key={lists.at(-1)?.id}
      files={lists}
      action={
        canLook && (
          <>
            <Button busy={busy} onClick={() => void look()}>
              <SearchIcon />
              {t("changes.now")}
            </Button>
            {failed && <ErrorLine>{failed}</ErrorLine>}
          </>
        )
      }
      empty={
        <EmptyState
          title={t("changes.none")}
          hint={canLook ? t("changes.noneHint") : undefined}
        />
      }
    />
  );
}
