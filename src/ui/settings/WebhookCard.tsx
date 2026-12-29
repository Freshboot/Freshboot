import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { useLoad } from "@/data/use-load";
import { ask, send } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { attempt } from "@/settings/save";
import { WebhookState, type WebhookFormat } from "@/types/follow";

const FORMATS: WebhookFormat[] = ["json", "discord", "slack", "ntfy"];

/** Where news goes, of one app or of the whole server. */
export function WebhookCard({ path }: { path: string }) {
  const { t } = useTranslation();
  const { data, reload } = useLoad(path, WebhookState);
  const [url, setUrl] = useState("");
  const [chosen, setChosen] = useState<WebhookFormat | null>(null);
  const hook = data?.webhook ?? null;
  const format = chosen ?? hook?.format ?? "json";

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const done = await attempt(t, () =>
      ask("PUT", path, { url, format }, WebhookState),
    );
    if (done) setUrl("");
    reload();
  };
  const remove = async () => {
    await attempt(t, () => send("DELETE", path), t("webhook.removed"));
    reload();
  };

  return (
    <SectionCard
      title={t("webhook.title")}
      className="shrink-0"
      help={{ core: "apps" }}
    >
      <form className="flex flex-col gap-3" onSubmit={save}>
        <p className="text-fg-dim">{t("webhook.hint")}</p>
        <FormRow
          label={t("webhook.url")}
          hint={hook ? t("webhook.saved", { host: hook.host }) : undefined}
        >
          <Input
            type="url"
            autoComplete="off"
            required
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </FormRow>
        <FormRow label={t("webhook.format")}>
          <Select
            value={format}
            onValueChange={(value) => setChosen(value as WebhookFormat)}
            options={FORMATS.map((value) => ({
              value,
              label: t(`webhook.formats.${value}`),
            }))}
          />
        </FormRow>
        {hook?.sentAt &&
          (hook.error ? (
            <ErrorLine>
              {t("webhook.failed", {
                at: formatDateTime(hook.sentAt),
                reason: hook.error,
              })}
            </ErrorLine>
          ) : (
            <p className="text-fg-dim">
              {t("webhook.sent", { at: formatDateTime(hook.sentAt) })}
            </p>
          ))}
        <FormActions>
          <Button type="submit" disabled={!url}>
            {t("webhook.save")}
          </Button>
          {hook && (
            <Button onClick={() => void remove()}>{t("webhook.remove")}</Button>
          )}
        </FormActions>
      </form>
    </SectionCard>
  );
}
