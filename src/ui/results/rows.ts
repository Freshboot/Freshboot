import type { TFunction } from "i18next";
import type { KeptFile } from "@/types/tests";
import { momentName } from "./files";

/** The screenshots of one moment. */
interface Row {
  key: string;
  label: string;
  at: string;
  /** For each machine, its pictures of this moment. */
  pictures: Map<string, KeptFile[]>;
}

/**
 * Lines up screenshots of the same moment across machines: each automatic
 * moment is a row, and the first screenshot a person took on each machine,
 * the second, and so on. Edited copies stay beside their original.
 */
export function rowsOf(t: TFunction, files: KeptFile[]): Row[] {
  const rows = new Map<string, Row>();
  const keys = new Map<string, string>();
  const byHand = new Map<string, number>();
  const shots = files
    .filter((file) => file.kind === "screenshot")
    .sort((a, b) => a.at.localeCompare(b.at));
  const put = (key: string, label: string, file: KeptFile) => {
    keys.set(file.id, key);
    const row = rows.get(key) ?? {
      key,
      label,
      at: file.at,
      pictures: new Map<string, KeptFile[]>(),
    };
    rows.set(key, row);
    row.pictures.set(file.machine, [
      ...(row.pictures.get(file.machine) ?? []),
      file,
    ]);
  };
  for (const file of shots.filter((one) => !one.copyOf)) {
    if (file.moment) {
      put(`${file.moment}:${file.run}`, momentName(t, file), file);
      continue;
    }
    const place = (byHand.get(file.machine) ?? 0) + 1;
    byHand.set(file.machine, place);
    put(`hand:${place}`, t("shots.byHandNumber", { number: place }), file);
  }
  // A copy goes where the screenshot it came from is.
  for (const file of shots.filter((one) => one.copyOf)) {
    const key = keys.get(file.copyOf!);
    const row = key ? rows.get(key) : undefined;
    put(row?.key ?? "edited", row?.label ?? t("shots.edited"), file);
  }
  return [...rows.values()].sort((a, b) => a.at.localeCompare(b.at));
}
