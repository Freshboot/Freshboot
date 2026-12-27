import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { CopyLine } from "@/components/copy-line";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { QrCode } from "@/components/qr-code";
import { errorText } from "@/lib/errors";
import type { NewSecondStep } from "@/types/accounts";

/** Asks for a code of the authenticator app. */
export function CodeForm({
  submit,
  hint,
  onCode,
  primary = true,
  children,
}: {
  /** The button's text. */
  submit: string;
  hint?: string;
  onCode: (code: string) => Promise<void>;
  primary?: boolean;
  /** More buttons. */
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const send = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await onCode(code);
    } catch (problem) {
      setError(errorText(t, problem));
      // It works once, so this one is of no use any more.
      setCode("");
    }
    setBusy(false);
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={send}>
      <FormRow label={t("secondStep.code")} hint={hint} error={error}>
        <Input
          required
          autoFocus
          // Backup codes have letters.
          autoComplete="one-time-code"
          autoCapitalize="none"
          spellCheck={false}
          minLength={6}
          maxLength={20}
          className="font-mono"
          value={code}
          onChange={(event) => setCode(event.target.value)}
        />
      </FormRow>
      <FormActions>
        <Button
          type="submit"
          variant={primary ? "primary" : undefined}
          busy={busy}
        >
          {submit}
        </Button>
        {children}
      </FormActions>
    </form>
  );
}

/** Backup codes, which are shown this once. */
export function BackupCodeList({
  codes,
  onDone,
}: {
  codes: string[];
  onDone: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      <p>{t("secondStep.codesHint")}</p>
      <CopyLine value={codes.join("\n")} wrap />
      <Button variant="primary" className="self-start" onClick={onDone}>
        {t("secondStep.codesSaved")}
      </Button>
    </div>
  );
}

/**
 * Puts a secret in an authenticator app, checks the first code and shows the
 * backup codes.
 */
export function SetUpCodes({
  begin,
  turnOn,
  onDone,
  children,
}: {
  begin: () => Promise<NewSecondStep>;
  /** Gives the backup codes. */
  turnOn: (first: { ticket: string; code: string }) => Promise<string[]>;
  onDone: () => void;
  /** More buttons beside the one that turns it on. */
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [step, setStep] = useState<NewSecondStep | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    begin().then(
      (made) => !gone && setStep(made),
      (problem) => !gone && setError(errorText(t, problem)),
    );
    return () => {
      gone = true;
    };
    // Another secret in the middle of it would make the scanned one useless.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (codes) return <BackupCodeList codes={codes} onDone={onDone} />;
  if (error) return <ErrorLine>{error}</ErrorLine>;
  if (!step) return <p role="status">{t("common.loading")}</p>;
  return (
    <div className="flex flex-col gap-3">
      <p>{t("secondStep.scan")}</p>
      <QrCode
        value={step.address}
        label={t("secondStep.qr")}
        className="w-list"
      />
      <FormRow label={t("secondStep.secret")}>
        <CopyLine value={step.secret} wrap />
      </FormRow>
      <CodeForm
        submit={t("secondStep.turnOn")}
        hint={t("secondStep.firstHint")}
        onCode={async (code) =>
          setCodes(await turnOn({ ticket: step.ticket, code }))
        }
      >
        {children}
      </CodeForm>
    </div>
  );
}
