import type { TFunction } from "i18next";
import { z } from "zod";
import { useLoad } from "@/data/use-load";
import { KeptFile } from "@/types/tests";

const Kept = z.object({ items: z.array(KeptFile) });

/** Everything kept of a test, the oldest first. */
export function useFiles(test: string) {
  const { data, error } = useLoad(`/tests/${test}/artifacts`, Kept, [
    "artifact.added",
    "operation.changed",
  ]);
  return { files: data?.items ?? null, error };
}

export const filesOf = (
  files: KeptFile[],
  machine: string,
  kind: KeptFile["kind"],
) => files.filter((file) => file.machine === machine && file.kind === kind);

/** Why a screenshot exists, in words. */
export const momentName = (t: TFunction, file: KeptFile) =>
  file.copyOf
    ? t("shots.edited")
    : file.moment
      ? t(`shots.moment.${file.moment}`)
      : t("shots.byHand");
