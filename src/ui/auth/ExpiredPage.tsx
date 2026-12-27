import { useTranslation } from "react-i18next";
import { AuthFrame } from "@/auth/AuthFrame";
import { Button } from "@/components/button";
import { session } from "@/data/session";

/** The address stays, so signing in comes back to the same place. */
export function ExpiredPage() {
  const { t } = useTranslation();
  return (
    <AuthFrame title={t("auth.expiredTitle")} hint={t("auth.expiredHint")}>
      <Button
        variant="primary"
        autoFocus
        onClick={() => session.set({ status: "signed_out" })}
      >
        {t("auth.signIn")}
      </Button>
    </AuthFrame>
  );
}
