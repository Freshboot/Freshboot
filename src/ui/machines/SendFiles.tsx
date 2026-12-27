import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/dialog";
import { formatSize } from "@/lib/format";
import type { Machine } from "@/types/tests";
import { canInstall, sendFiles } from "./send-files";

interface Waiting {
  machine: Machine;
  files: File[];
}

/**
 * Sends files to a machine. Asks first when one of them could be installed.
 * Render `dialog` once on the page.
 */
export function useSendFiles() {
  const { t } = useTranslation();
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const send = useCallback(
    (machine: Machine, files: File[]) => {
      if (!files.length) return;
      if (files.some((file) => canInstall(machine, file))) {
        setWaiting({ machine, files });
      } else void sendFiles(t, machine, files, false);
    },
    [t],
  );
  const go = (install: boolean) => {
    if (!waiting) return;
    setWaiting(null);
    const { machine, files } = waiting;
    if (!install) return void sendFiles(t, machine, files, false);
    // What can't be installed is only copied, and first, it may be needed.
    const apps = files.filter((file) => canInstall(machine, file));
    const rest = files.filter((file) => !apps.includes(file));
    void sendFiles(t, machine, rest, false).then(() =>
      sendFiles(t, machine, apps, true),
    );
  };
  const dialog = (
    <Dialog
      open={waiting !== null}
      onOpenChange={(open) => !open && setWaiting(null)}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("files.title", { system: waiting?.machine.system.name })}
          </DialogTitle>
          <DialogDescription>{t("files.hint")}</DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-1">
          {waiting?.files.map((file) => (
            <li key={file.name} className="flex min-w-0 gap-2">
              <span className="truncate" dir="ltr">
                {file.name}
              </span>
              <span className="shrink-0 text-fg-dim">
                {formatSize(file.size)}
              </span>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button onClick={() => go(false)}>{t("files.copyOnly")}</Button>
          <Button variant="primary" onClick={() => go(true)}>
            {t("files.install")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  return { send, dialog };
}
