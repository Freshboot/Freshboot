import type { TFunction } from "i18next";
import { RequestFailed } from "@/lib/api";

/** What to tell a person when a request did not work. */
export function errorText(t: TFunction, problem: unknown): string {
  if (!(problem instanceof RequestFailed)) return t("errors.noAnswer");
  if (problem.code === "too_many_requests" && problem.retryAfter) {
    return t("errors.tooMany", { count: problem.retryAfter });
  }
  if (problem.code === "wrong_password") return t("errors.wrongPassword");
  if (problem.code === "link_not_valid") return t("errors.linkNotValid");
  return problem.message;
}

export const codeOf = (problem: unknown) =>
  problem instanceof RequestFailed ? problem.code : null;
