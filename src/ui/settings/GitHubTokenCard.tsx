import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { FormActions, FormRow } from "@/components/form-row";
import { PasswordInput } from "@/components/password-input";
import { SectionCard } from "@/components/section-card";
import { useLoad } from "@/data/use-load";
import { ask, send } from "@/lib/api";
import { attempt } from "@/settings/save";
import { GitHubToken } from "@/types/apps";

/** Each person's own, used when they add a build from GitHub. */
export function GitHubTokenCard() {
  const { t } = useTranslation();
  const { data, reload } = useLoad("/me/github-token", GitHubToken);
  const [token, setToken] = useState("");

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const done = await attempt(t, () =>
      ask("PUT", "/me/github-token", { token }, GitHubToken),
    );
    if (done) setToken("");
    reload();
  };
  const remove = async () => {
    await attempt(
      t,
      () => send("DELETE", "/me/github-token"),
      t("settings.github.removed"),
    );
    reload();
  };

  return (
    <SectionCard title={t("settings.github.title")}>
      <form className="flex flex-col gap-3" onSubmit={save}>
        <FormRow
          label={t("settings.github.token")}
          hint={
            data?.set ? t("settings.github.saved") : t("settings.github.hint")
          }
        >
          <PasswordInput
            autoComplete="off"
            required
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
        </FormRow>
        <FormActions>
          <Button type="submit" variant="primary" disabled={!token}>
            {t("common.save")}
          </Button>
          {data?.set && (
            <Button onClick={() => void remove()}>
              {t("settings.github.remove")}
            </Button>
          )}
        </FormActions>
      </form>
    </SectionCard>
  );
}
