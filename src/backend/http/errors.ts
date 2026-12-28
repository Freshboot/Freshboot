import type { ErrorBody, ErrorCode } from "../../types/common.ts";

const statusOf: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  too_large: 413,
  too_many_requests: 429,
  unknown_method: 501,
  not_supported: 422,
  not_ready: 409,
  no_room: 503,
  timed_out: 504,
  cancelled: 409,
  host_lost: 502,
  internal: 500,
};

/**
 * A problem a person may read about. Hosts have codes of their own, like
 * installer_failed, and those are a 422.
 */
export class Problem extends Error {
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;
  /** Lines of a log that say more, from a host. */
  readonly details: string[] | undefined;

  constructor(
    code: ErrorCode | (string & {}),
    message: string,
    options: {
      retryAfterSeconds?: number;
      details?: string[] | undefined;
    } = {},
  ) {
    super(message);
    this.name = "Problem";
    this.code = code;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.details = options.details;
  }

  get status(): number {
    return (statusOf as Record<string, number>)[this.code] ?? 422;
  }

  get body(): ErrorBody {
    return {
      code: this.code,
      message: this.message,
      ...(this.details && { details: this.details }),
    };
  }
}
