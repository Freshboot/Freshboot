import { useTranslation } from "react-i18next";
import { FormRow } from "@/components/form-row";
import { PasswordInput } from "@/components/password-input";
import { MIN_PASSWORD } from "@/types/accounts";

/** A new password and the same again. */
export function NewPasswordRows({
  label,
  password,
  again,
  onPassword,
  onAgain,
  errors,
}: {
  label: string;
  password: string;
  again: string;
  onPassword: (value: string) => void;
  onAgain: (value: string) => void;
  errors: { password?: string; again?: string };
}) {
  const { t } = useTranslation();
  return (
    <>
      <FormRow
        label={label}
        hint={t("auth.passwordRule", { count: MIN_PASSWORD })}
        error={errors.password}
      >
        <PasswordInput
          required
          value={password}
          onChange={(event) => onPassword(event.target.value)}
        />
      </FormRow>
      <FormRow label={t("auth.passwordAgain")} error={errors.again}>
        <PasswordInput
          required
          value={again}
          onChange={(event) => onAgain(event.target.value)}
        />
      </FormRow>
    </>
  );
}
