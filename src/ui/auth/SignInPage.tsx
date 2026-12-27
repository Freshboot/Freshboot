import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AuthFrame } from "@/auth/AuthFrame";
import { Button } from "@/components/button";
import { ErrorLine, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { PasswordInput } from "@/components/password-input";
import { refreshSession } from "@/data/session";
import { ask } from "@/lib/api";
import { codeOf, errorText } from "@/lib/errors";
import { SignInResult } from "@/types/accounts";

/** `hint` says what somebody signs in for. */
export function SignInPage({ hint }: { hint?: string }) {
  const { t } = useTranslation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // A second step, when there is one, is another status to show here.
      const result = await ask(
        "POST",
        "/auth/sign-in",
        { username, password },
        SignInResult,
      );
      if (result.status === "signed_in") await refreshSession();
    } catch (problem) {
      setError(
        codeOf(problem) === "unauthorized"
          ? t("auth.wrongSignIn")
          : errorText(t, problem),
      );
    }
    setBusy(false);
  };

  return (
    <AuthFrame title={t("auth.signInTitle")} hint={hint}>
      <form className="flex flex-col gap-3" onSubmit={signIn}>
        <FormRow label={t("auth.username")}>
          <Input
            required
            autoFocus
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </FormRow>
        <FormRow label={t("auth.password")}>
          <PasswordInput
            required
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </FormRow>
        {error && <ErrorLine>{error}</ErrorLine>}
        <Button type="submit" variant="primary" busy={busy}>
          {t("auth.signIn")}
        </Button>
      </form>
      {/* Single sign-on buttons go here. */}
    </AuthFrame>
  );
}
