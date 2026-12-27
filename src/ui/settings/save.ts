import type { TFunction } from "i18next";
import { toast } from "sonner";
import { errorText } from "@/lib/errors";

/** Runs a change and says how it went. True when it worked. */
export async function attempt(
  t: TFunction,
  change: () => Promise<unknown>,
  done = t("settings.saved"),
): Promise<boolean> {
  try {
    await change();
    toast.success(done, { id: "saved" });
    return true;
  } catch (problem) {
    toast.error(errorText(t, problem));
    return false;
  }
}
