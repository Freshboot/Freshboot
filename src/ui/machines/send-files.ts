import type { TFunction } from "i18next";
import { toast } from "sonner";
import { ask, get, RequestFailed } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { ApiError } from "@/types/api";
import { Operation, Upload, type Machine } from "@/types/tests";

const INSTALLABLE: Record<Machine["system"]["family"], RegExp> = {
  windows: /\.(exe|msi|msix|msixbundle|appx|appxbundle|zip)$/i,
  linux: /\.(deb|rpm|appimage|flatpak|snap|zip|tar|tgz|txz|tar\.\w+)$/i,
  android: /\.(apk|apks|xapk|apkm)$/i,
};

/** Whether a file looks like something this system can install. */
export const canInstall = ({ system }: Machine, file: File) =>
  INSTALLABLE[system.family].test(file.name);

/** Waits for the end of something a machine does, however long it takes. */
async function finished(operation: Operation): Promise<Operation> {
  let now = operation;
  while (now.state === "running") {
    now = await get(`/operations/${now.id}?wait=60`, Operation);
  }
  return now;
}

/** Tells a machine to do something and gives how it went. */
export const act = async (machine: string, what: string, body: object = {}) =>
  finished(await ask("POST", `/machines/${machine}/${what}`, body, Operation));

export const operationProblem = (t: TFunction, operation: Operation) =>
  operation.state === "done" || operation.state === "running"
    ? null
    : (operation.error?.message ?? t(`operations.${operation.state}`));

/** Not fetch, which can't say how much of a file is sent. */
function upload(file: File, sent: (percent: number) => void): Promise<Upload> {
  return new Promise((done, failed) => {
    const request = new XMLHttpRequest();
    request.open(
      "POST",
      `/api/v1/uploads?name=${encodeURIComponent(file.name)}`,
    );
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.upload.onprogress = ({ loaded, total }) =>
      sent(Math.floor((100 * loaded) / (total || 1)));
    request.onerror = () => failed(new Error("no answer"));
    request.onload = () => {
      try {
        const answer: unknown = JSON.parse(request.responseText);
        if (request.status < 300) return done(Upload.parse(answer));
        const { code, message } = ApiError.parse(answer).error;
        failed(new RequestFailed(code, message, request.status, null));
      } catch {
        failed(new Error("not an answer"));
      }
    };
    request.send(file);
  });
}

/** Opens what an installer added. Null when there is nothing to open. */
export async function openInstalled(machine: string, install: Operation) {
  const app = install.kind === "install" ? install.result?.apps[0] : undefined;
  if (!app) return null;
  return act(machine, "launch", { target: { kind: "app", id: app.id } });
}

/** Copies files into a machine, one after the other, and may install them. */
export async function sendFiles(
  t: TFunction,
  machine: Machine,
  files: File[],
  install: boolean,
) {
  const system = machine.system.name;
  for (const file of files) {
    const { name } = file;
    const id = toast.loading(t("files.sending", { name, percent: 0 }));
    try {
      const { id: uploaded } = await upload(file, (percent) =>
        toast.loading(t("files.sending", { name, percent }), { id }),
      );
      toast.loading(
        install
          ? t("files.installing", { name, system })
          : t("files.copying", { name, system }),
        { id },
      );
      const operation = await act(machine.id, install ? "install" : "files", {
        file: uploaded,
      });
      const problem = operationProblem(t, operation);
      if (problem) {
        toast.error(t("files.failed", { name }), { id, description: problem });
        continue;
      }
      // Nobody knows yet if it is installed when a person has to go on.
      const { message, exitCode, apps } =
        operation.kind === "install" ? (operation.result ?? {}) : {};
      if (message && exitCode === undefined && !apps?.length) {
        toast.info(message, { id });
        continue;
      }
      toast.success(
        install
          ? t("files.installed", { name, system })
          : t("files.sent", { name, system }),
        {
          id,
          description:
            operation.kind === "put_file" ? operation.result?.path : message,
        },
      );
      if (install) await openInstalled(machine.id, operation);
    } catch (problem) {
      toast.error(t("files.failed", { name }), {
        id,
        description: errorText(t, problem),
      });
    }
  }
}
