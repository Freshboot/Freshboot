import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AuthFrame } from "@/auth/AuthFrame";
import { NewAccountForm } from "@/auth/NewAccountForm";
import { NewPasswordRows } from "@/auth/NewPasswordRows";
import { checkNewPassword } from "@/auth/password-rules";
import { Button } from "@/components/button";
import { ErrorLine } from "@/components/form-row";
import { refreshSession } from "@/data/session";
import { ask, send } from "@/lib/api";
import { codeOf, errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { LinkInfo } from "@/types/accounts";

function ResetForm({ token, onDone }: { token: string; onDone: () => void }) {
  const { t } = useTranslation();
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{
    password?: string;
    again?: string;
    form?: string;
  }>({});

  const reset = async (event: FormEvent) => {
    event.preventDefault();
    const found = checkNewPassword(t, password, again);
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    try {
      await send("POST", "/auth/reset", { token, password });
      onDone();
    } catch (problem) {
      const text = errorText(t, problem);
      setErrors(
        codeOf(problem) === "weak_password"
          ? { password: text }
          : { form: text },
      );
      setBusy(false);
    }
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={reset} noValidate>
      <NewPasswordRows
        label={t("auth.newPassword")}
        password={password}
        again={again}
        onPassword={setPassword}
        onAgain={setAgain}
        errors={errors}
      />
      {errors.form && <ErrorLine>{errors.form}</ErrorLine>}
      <Button type="submit" variant="primary" busy={busy}>
        {t("auth.setPassword")}
      </Button>
    </form>
  );
}

/** Where an invite link and a password reset link lead. */
export function LinkPage() {
  const { t } = useTranslation();
  const [token] = useState(() => window.location.hash.slice(1));
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let gone = false;
    ask("POST", "/auth/link", { token }, LinkInfo).then(
      (found) => !gone && setInfo(found),
      (problem) => !gone && setError(errorText(t, problem)),
    );
    return () => {
      gone = true;
    };
  }, [token, t]);

  const leave = async () => {
    await refreshSession();
    navigate("/", { replace: true });
  };

  if (error) {
    return (
      <AuthFrame title={t("auth.linkTitle")}>
        <ErrorLine>{error}</ErrorLine>
        <Button onClick={() => void leave()}>{t("auth.goToSignIn")}</Button>
      </AuthFrame>
    );
  }
  if (done) {
    return (
      <AuthFrame
        title={t("auth.resetDoneTitle")}
        hint={t("auth.resetDoneHint")}
      >
        <Button variant="primary" onClick={() => void leave()}>
          {t("auth.goToSignIn")}
        </Button>
      </AuthFrame>
    );
  }
  if (!info) {
    return (
      <AuthFrame title={t("auth.linkTitle")}>
        <p role="status">{t("common.loading")}</p>
      </AuthFrame>
    );
  }
  if (info.kind === "reset") {
    return (
      <AuthFrame
        title={t("auth.resetTitle")}
        hint={t("auth.resetHint", { name: info.username })}
      >
        <ResetForm token={token} onDone={() => setDone(true)} />
      </AuthFrame>
    );
  }
  return (
    <AuthFrame
      title={t("auth.inviteTitle")}
      hint={t(`auth.inviteHint.${info.role}`)}
    >
      <NewAccountForm
        submit={t("auth.createAccount")}
        onSubmit={async (account) => {
          await send("POST", "/auth/invite", { token, ...account });
          await leave();
        }}
      />
    </AuthFrame>
  );
}
