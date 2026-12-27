import type { TFunction } from "i18next";
import { toast } from "sonner";
import { showTest } from "@/data/live";
import { ask } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { newTestOf, noOptions } from "@/new-test/options";
import { Test, type SystemOffer } from "@/types/tests";

/** One clean machine of this system, shown as soon as it is asked for. */
export async function openMachine(t: TFunction, system: SystemOffer) {
  try {
    const test = await ask(
      "POST",
      "/tests",
      newTestOf(system.name, undefined, [system], noOptions),
      Test,
    );
    showTest(test);
    const [machine] = test.machines;
    navigate(`/tests/${test.id}${machine ? `/${machine.id}` : ""}`);
  } catch (problem) {
    toast.error(errorText(t, problem));
  }
}
