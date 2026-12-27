import type { TFunction } from "i18next";
import { MIN_PASSWORD, Username } from "@/types/accounts";

/** What the server would turn down, said before it is asked. */
export function checkNewPassword(
  t: TFunction,
  password: string,
  again: string,
): { password?: string; again?: string } {
  return {
    ...(password.length < MIN_PASSWORD && {
      password: t("auth.passwordRule", { count: MIN_PASSWORD }),
    }),
    ...(password !== again && { again: t("auth.passwordsDiffer") }),
  };
}

export const checkUsername = (t: TFunction, username: string) =>
  Username.safeParse(username).success ? undefined : t("auth.usernameRule");
