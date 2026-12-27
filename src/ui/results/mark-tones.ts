import type { StatusTone } from "@/components/status";
import type { Verdict } from "@/types/tests";

export const markTones: Record<Verdict, StatusTone> = {
  works: "ok",
  problem: "bad",
  unchecked: "idle",
};
