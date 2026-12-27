/** What an admin says about where Windows comes from. */
import type { z } from "zod";
import { ProductKey, type SourceKind } from "@/types/systems";

export interface SourceChoice {
  kind: z.infer<typeof SourceKind>;
  /** A file in the iso folder of the host. */
  name: string;
  /** An ISO that was just sent. */
  upload: { id: string; name: string } | null;
  key: string;
}

export const NO_CHOICE: SourceChoice = {
  kind: "publisher",
  name: "",
  upload: null,
  key: "",
};

export const isProductKey = (key: string) =>
  key === "" || ProductKey.safeParse(key).success;

/**
 * What to ask the server for. Undefined leaves it to the host, null means the
 * choice is not complete yet.
 */
export function sourceOf({ kind, name, upload, key }: SourceChoice) {
  if (kind === "evaluation") return { kind };
  if (!isProductKey(key)) return null;
  const own = key ? { key } : {};
  if (kind === "publisher") return key ? { kind, ...own } : undefined;
  if (upload) return { kind, upload: upload.id, ...own };
  return name ? { kind, name, ...own } : null;
}

export type BuildSource = NonNullable<ReturnType<typeof sourceOf>>;
