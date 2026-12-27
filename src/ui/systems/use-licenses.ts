import { z } from "zod";
import { useLoad } from "@/data/use-load";
import { AcceptedLicense } from "@/types/systems";

const Accepted = z.object({ licenses: z.array(AcceptedLicense) });

/** Licenses somebody accepted before. Null while it loads. For admins. */
export function useLicenses() {
  const { data } = useLoad("/licenses", Accepted, ["system.changed"]);
  return data?.licenses ?? null;
}
