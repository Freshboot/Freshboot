/** Shapes of what the server says about keeping results. */
import { z } from "zod";

export const ResultOptions = z.object({
  /** Whether this server records at all. */
  record: z.boolean(),
  /** How long a finished test stays unless it is pinned. */
  keepDays: z.int(),
  maxStorageGb: z.int(),
});
export type ResultOptions = z.infer<typeof ResultOptions>;
