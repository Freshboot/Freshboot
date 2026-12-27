import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { BackupCodeList, CodeForm, SetUpCodes } from "@/auth/SecondStep";
import { Button } from "@/components/button";
import { ErrorLine, FormActions } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { refreshSession, useNeedsPassword } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask, send } from "@/lib/api";
import { ConfirmPassword } from "@/settings/ConfirmPassword";
import { BackupCodes, MySecondStep, NewSecondStep } from "@/types/accounts";

type Doing = "confirm" | "set-up" | "new-codes" | "turn-off";

/** Codes from an authenticator app for the account that is signed in. */
export function SecondStepCard() {
  const { t } = useTranslation();
  const needsPassword = useNeedsPassword();
  const { data, error, reload } = useLoad("/me/second-step", MySecondStep);
  const [doing, setDoing] = useState<Doing | null>(null);
  const [password, setPassword] = useState<string>();
  const [codes, setCodes] = useState<string[] | null>(null);

  const done = () => {
    setDoing(null);
    setCodes(null);
    setPassword(undefined);
    reload();
    void refreshSession();
  };
  const cancel = <Button onClick={done}>{t("common.cancel")}</Button>;

  const content = () => {
    if (error) return <ErrorLine>{error}</ErrorLine>;
    if (!data) return <p role="status">{t("common.loading")}</p>;
    if (codes) return <BackupCodeList codes={codes} onDone={done} />;
    switch (doing) {
      case "confirm":
        return (
          <ConfirmPassword
            submit={t("secondStep.next")}
            onCancel={done}
            onConfirm={async (typed) => {
              // Asked for here already, so a wrong one shows at its field.
              await ask(
                "POST",
                "/me/second-step/begin",
                { password: typed },
                NewSecondStep,
              );
              setPassword(typed);
              setDoing("set-up");
            }}
          />
        );
      case "set-up":
        return (
          <SetUpCodes
            begin={() =>
              ask("POST", "/me/second-step/begin", { password }, NewSecondStep)
            }
            turnOn={async (first) => {
              const made = await ask(
                "POST",
                "/me/second-step/turn-on",
                first,
                BackupCodes,
              );
              return made.codes;
            }}
            onDone={() => {
              toast.success(t("secondStep.isOn"));
              done();
            }}
          >
            {cancel}
          </SetUpCodes>
        );
      case "new-codes":
        return (
          <CodeForm
            submit={t("secondStep.newCodes")}
            hint={t("secondStep.codeHint")}
            onCode={async (code) => {
              const path = "/me/second-step/backup-codes";
              setCodes((await ask("POST", path, { code }, BackupCodes)).codes);
            }}
          >
            {cancel}
          </CodeForm>
        );
      case "turn-off":
        return (
          <CodeForm
            submit={t("secondStep.turnOff")}
            hint={t("secondStep.codeHint")}
            onCode={async (code) => {
              await send("POST", "/me/second-step/turn-off", { code });
              toast.success(t("secondStep.isOff"));
              done();
            }}
          >
            {cancel}
          </CodeForm>
        );
      case null:
        return data.on ? (
          <>
            <p>{t("secondStep.on", { count: data.backupCodesLeft })}</p>
            {data.needed && (
              <p className="text-fg-dim">{t("secondStep.needed")}</p>
            )}
            <FormActions>
              <Button onClick={() => setDoing("new-codes")}>
                {t("secondStep.newCodes")}
              </Button>
              {!data.needed && (
                <Button onClick={() => setDoing("turn-off")}>
                  {t("secondStep.turnOff")}
                </Button>
              )}
            </FormActions>
          </>
        ) : (
          <>
            <p className="text-fg-dim">{t("secondStep.off")}</p>
            <FormActions>
              <Button
                onClick={() => setDoing(needsPassword ? "confirm" : "set-up")}
              >
                {t("secondStep.setUp")}
              </Button>
            </FormActions>
          </>
        );
    }
  };
  return <SectionCard title={t("secondStep.name")}>{content()}</SectionCard>;
}
