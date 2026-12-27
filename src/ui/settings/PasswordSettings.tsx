import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { NewPasswordRows } from "@/auth/NewPasswordRows";
import { checkNewPassword } from "@/auth/password-rules";
import { Button } from "@/components/button";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { PasswordInput } from "@/components/password-input";
import { SectionCard } from "@/components/section-card";
import { useMe } from "@/data/session";
import { send } from "@/lib/api";
import { codeOf, errorText } from "@/lib/errors";
import { LinkedAccountsCard } from "@/settings/LinkedAccountsCard";
import { SecondStepCard } from "@/settings/SecondStepCard";

interface Errors {
  current?: string;
  password?: string;
  again?: string;
  form?: string;
}

function PasswordCard() {
  const { t } = useTranslation();
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Errors>({});

  const change = async (event: FormEvent) => {
    event.preventDefault();
    const found = checkNewPassword(t, password, again);
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    try {
      await send("POST", "/me/password", { current, password });
      setCurrent("");
      setPassword("");
      setAgain("");
      toast.success(t("settings.password.changed"));
    } catch (problem) {
      const text = errorText(t, problem);
      const code = codeOf(problem);
      setErrors(
        code === "wrong_password"
          ? { current: text }
          : code === "weak_password"
            ? { password: text }
            : { form: text },
      );
    }
    setBusy(false);
  };

  return (
    <SectionCard title={t("auth.password")}>
      <form className="flex flex-col gap-3" onSubmit={change} noValidate>
        <FormRow label={t("settings.password.current")} error={errors.current}>
          <PasswordInput
            required
            autoComplete="current-password"
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
          />
        </FormRow>
        <NewPasswordRows
          label={t("auth.newPassword")}
          password={password}
          again={again}
          onPassword={setPassword}
          onAgain={setAgain}
          errors={errors}
        />
        {errors.form && <ErrorLine>{errors.form}</ErrorLine>}
        <FormActions>
          <Button type="submit" variant="primary" busy={busy}>
            {t("settings.password.change")}
          </Button>
        </FormActions>
      </form>
    </SectionCard>
  );
}

export function PasswordSettings() {
  const { t } = useTranslation();
  const { user } = useMe();
  return (
    <>
      {user.password ? (
        <PasswordCard />
      ) : (
        <SectionCard title={t("auth.password")}>
          <p className="text-fg-dim">{t("settings.password.none")}</p>
        </SectionCard>
      )}
      <SecondStepCard />
      <LinkedAccountsCard />
    </>
  );
}
