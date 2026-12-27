import { useTranslation } from "react-i18next";
import { AuthFrame } from "@/auth/AuthFrame";
import { NewAccountForm } from "@/auth/NewAccountForm";
import { refreshSession } from "@/data/session";
import { send } from "@/lib/api";
import { codeOf } from "@/lib/errors";
import { navigate } from "@/lib/router";

export function FirstAccountPage() {
  const { t } = useTranslation();
  return (
    <AuthFrame title={t("auth.firstTitle")} hint={t("auth.firstHint")}>
      <NewAccountForm
        submit={t("auth.createAccount")}
        onSubmit={async (account) => {
          try {
            await send("POST", "/auth/setup", account);
          } catch (problem) {
            // Somebody else made the first account a moment ago.
            if (codeOf(problem) === "conflict") await refreshSession();
            throw problem;
          }
          // Whoever set it up goes on to build the first system.
          navigate("/welcome", { replace: true });
          await refreshSession();
        }}
      />
    </AuthFrame>
  );
}
