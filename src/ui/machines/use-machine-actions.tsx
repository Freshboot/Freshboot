import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  ClockIcon,
  DeviceCameraIcon,
  ScreenFullIcon,
  UndoIcon,
  UploadIcon,
  XIcon,
} from "@/components/icons";
import type { RowAction } from "@/components/row-actions";
import { useConfirm } from "@/components/surface/surface-hooks";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { hasScreen, isUsable } from "@/lib/machines";
import { pickFiles } from "@/lib/pick-files";
import { navigate } from "@/lib/router";
import type { Machine } from "@/types/tests";
import { act, operationProblem } from "./send-files";

type Doing = "wipe" | "close" | "screenshot" | "extend";

export const artifactUrl = (id: string) => `/api/v1/artifacts/${id}`;

export function download(url: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = "";
  link.click();
}

/** What a person can do with one machine, for its buttons and its menu. */
export function useMachineActions(
  machine: Machine,
  {
    canChange,
    onFiles,
  }: {
    /** False for people who only watch. */
    canChange: boolean;
    onFiles: (machine: Machine, files: File[]) => void;
  },
) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [doing, setDoing] = useState<Doing | null>(null);
  const { id, system } = machine;
  const name = system.name;
  const usable = canChange && isUsable(machine);
  const over =
    machine.closeAsked || ["closing", "closed"].includes(machine.state.state);

  const run = async (what: Doing, work: () => Promise<unknown>) => {
    if (doing) return;
    setDoing(what);
    try {
      await work();
    } catch (problem) {
      toast.error(errorText(t, problem));
    } finally {
      setDoing(null);
    }
  };

  const wipe = async () => {
    const yes = await confirm({
      title: t("machine.wipeTitle", { name }),
      description: t("machine.wipeHint"),
      confirmLabel: t("machine.wipe"),
    });
    if (yes) await run("wipe", () => send("POST", `/machines/${id}/wipe`));
  };
  const close = async () => {
    const yes = await confirm({
      title: t("machine.closeTitle", { name }),
      description: t("machine.closeHint"),
      confirmLabel: t("common.close"),
    });
    if (yes) await run("close", () => send("POST", `/machines/${id}/close`));
  };
  const screenshot = () =>
    run("screenshot", async () => {
      const operation = await act(id, "screenshot");
      const problem = operationProblem(t, operation);
      if (problem) {
        toast.error(t("machine.screenshotFailed"), { description: problem });
        return;
      }
      const file = operation.kind === "screenshot" ? operation.result : null;
      toast.success(t("machine.screenshotDone", { name }), {
        action: file && {
          label: t("common.download"),
          onClick: () => download(artifactUrl(file.id)),
        },
      });
    });
  const extend = () =>
    run("extend", () => send("POST", `/machines/${id}/extend`, {}));
  const pick = async () => onFiles(machine, await pickFiles());
  const open = () => navigate(`/tests/${machine.test}/${id}`);

  const menu: RowAction[] = [
    ...(hasScreen(machine) || machine.state.state === "closed"
      ? [
          {
            id: "open",
            label: t("machine.openFull"),
            icon: <ScreenFullIcon />,
            onSelect: open,
          },
        ]
      : []),
    ...(canChange && !over
      ? [
          {
            id: "files",
            label: t("files.send"),
            icon: <UploadIcon />,
            disabled: !usable,
            onSelect: () => void pick(),
          },
          {
            id: "screenshot",
            label: t("machine.screenshot"),
            icon: <DeviceCameraIcon />,
            disabled: !usable,
            onSelect: () => void screenshot(),
          },
          {
            id: "extend",
            label: t("machine.extend"),
            icon: <ClockIcon />,
            disabled: !usable,
            onSelect: () => void extend(),
          },
          {
            id: "wipe",
            label: t("machine.wipe"),
            icon: <UndoIcon />,
            separator: true,
            disabled: !usable,
            onSelect: () => void wipe(),
          },
          {
            id: "close",
            label: t("machine.close"),
            icon: <XIcon />,
            danger: true,
            onSelect: () => void close(),
          },
        ]
      : []),
  ];
  return { doing, usable, over, wipe, close, screenshot, extend, open, menu };
}
