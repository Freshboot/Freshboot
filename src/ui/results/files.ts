import type { TFunction } from "i18next";
import { z } from "zod";
import { useLoad } from "@/data/use-load";
import type { SharedFile } from "@/types/share";
import { KeptFile } from "@/types/tests";

/** What the views need to know, also of a file that somebody shared. */
export type ShownFile = SharedFile & Partial<Pick<KeptFile, "copyOf" | "by">>;

const Kept = z.object({ items: z.array(KeptFile) });

/** Everything kept of a test, the oldest first. */
export function useFiles(test: string) {
  const { data, error } = useLoad(`/tests/${test}/artifacts`, Kept, [
    "artifact.added",
    "operation.changed",
  ]);
  return { files: data?.items ?? null, error };
}

export const filesOf = <T extends Pick<KeptFile, "machine" | "kind">>(
  files: T[],
  machine: string,
  kind: KeptFile["kind"],
): T[] =>
  files.filter((file) => file.machine === machine && file.kind === kind);

/** Why a screenshot exists, in words. */
export const momentName = (t: TFunction, file: ShownFile) =>
  file.copyOf
    ? t("shots.edited")
    : file.moment
      ? t(`shots.moment.${file.moment}`)
      : t("shots.byHand");

/** Whether there is a picture to show in place of a screen. */
export const hasKept = (files: ShownFile[]) =>
  files.some(({ kind }) => kind === "screenshot" || kind === "recording");
