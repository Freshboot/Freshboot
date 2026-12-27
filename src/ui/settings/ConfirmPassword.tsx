import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { FormActions, FormRow } from "@/components/form-row";
import { PasswordInput } from "@/components/password-input";
import { errorText } from "@/lib/errors";

/** The password once more, so a browser left open is not enough. */
export function ConfirmPassword({
  submit,
  onConfirm,
  onCancel,
}: {
  submit: string;
  onConfirm: (password: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const confirm = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm(password);
    } catch (problem) {
      setError(errorText(t, problem));
      setBusy(false);
    }
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={confirm}>
      <FormRow label={t("settings.password.current")} error={error}>
        <PasswordInput
          required
          autoFocus
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </FormRow>
      <FormActions>
        <Button type="submit" variant="primary" busy={busy}>
          {submit}
        </Button>
        <Button onClick={onCancel}>{t("common.cancel")}</Button>
      </FormActions>
    </form>
  );
}
