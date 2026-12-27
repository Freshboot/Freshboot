import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { NewPasswordRows } from "@/auth/NewPasswordRows";
import { checkNewPassword, checkUsername } from "@/auth/password-rules";
import { Button } from "@/components/button";
import { ErrorLine, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { codeOf, errorText } from "@/lib/errors";

export interface AccountInput {
  username: string;
  email: string | null;
  password: string;
}

/** Name, email and password for an account that does not exist yet. */
export function NewAccountForm({
  submit,
  onSubmit,
}: {
  /** The button's text. */
  submit: string;
  onSubmit: (account: AccountInput) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{
    username?: string;
    password?: string;
    again?: string;
    form?: string;
  }>({});

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const name = checkUsername(t, username);
    const found = {
      ...(name && { username: name }),
      ...checkNewPassword(t, password, again),
    };
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    try {
      await onSubmit({
        username: username.trim(),
        email: email.trim() || null,
        password,
      });
    } catch (problem) {
      const text = errorText(t, problem);
      const code = codeOf(problem);
      setErrors(
        code === "weak_password"
          ? { password: text }
          : code === "conflict"
            ? { username: text }
            : { form: text },
      );
      setBusy(false);
    }
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={send} noValidate>
      <FormRow label={t("auth.username")} error={errors.username}>
        <Input
          required
          autoFocus
          autoComplete="username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
        />
      </FormRow>
      <FormRow label={t("auth.emailOptional")}>
        <Input
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
      </FormRow>
      <NewPasswordRows
        label={t("auth.password")}
        password={password}
        again={again}
        onPassword={setPassword}
        onAgain={setAgain}
        errors={errors}
      />
      {errors.form && <ErrorLine>{errors.form}</ErrorLine>}
      <Button type="submit" variant="primary" busy={busy}>
        {submit}
      </Button>
    </form>
  );
}
