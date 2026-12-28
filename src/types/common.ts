import { z } from "zod";

/** Ids end up in file paths on both sides, so the characters are fixed. */
export const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const Time = z.iso.datetime({ offset: true });

/** A sentence for a person. Plain text, never HTML. */
export const Message = z.string().max(2000);

/** Error codes are open: a newer side may send one the other does not know. */
export const Code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

export const Count = z.int().min(0);

/**
 * The codes both sides use for the same thing. Failures of one machine have
 * more of them, see MachineState.
 */
export const errorCodes = [
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "too_large",
  "too_many_requests",
  "unknown_method",
  "not_supported",
  "not_ready",
  "no_room",
  "timed_out",
  "cancelled",
  "host_lost",
  "internal",
] as const;
export type ErrorCode = (typeof errorCodes)[number];

/** The lines of a log that say the most about a problem. */
export const Details = z.array(z.string().max(1000)).max(20);

export const ErrorBody = z.object({
  code: Code,
  message: Message,
  details: Details.optional(),
});
export type ErrorBody = z.infer<typeof ErrorBody>;
