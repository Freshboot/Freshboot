import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { buttonVariants } from "@/components/button-variants";
import { CopyLine } from "@/components/copy-line";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { DownloadIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { SecretDialog } from "@/components/secret-dialog";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { Textarea } from "@/components/textarea";
import { atLeast, useMe } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { KeyList } from "@/settings/KeyList";
import { ApiKey, CreatedApiKey, roles, type Role } from "@/types/accounts";
import { pageOf } from "@/types/api";

const DAY_MS = 86_400_000;
const LASTS = ["0", "30", "90", "365"] as const;

export function KeysSettings() {
  const { t } = useTranslation();
  const me = useMe();
  const { data, error, reload } = useLoad("/keys?limit=200", pageOf(ApiKey));
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>(me.role);
  const [days, setDays] = useState<(typeof LASTS)[number]>("90");
  const [addresses, setAddresses] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      const made = await ask(
        "POST",
        "/keys",
        {
          name,
          role,
          expiresAt:
            days === "0"
              ? null
              : new Date(Date.now() + Number(days) * DAY_MS).toISOString(),
          addresses: addresses.split(/[\s,]+/).filter(Boolean),
        },
        CreatedApiKey,
      );
      setSecret(made.secret);
      setName("");
      setAddresses("");
      reload();
    } catch (problem) {
      setFailed(errorText(t, problem));
    }
    setBusy(false);
  };

  return (
    <>
      <SectionCard title={t("settings.sections.keys")}>
        {error && <ErrorLine>{error}</ErrorLine>}
        {!data && !error && <p role="status">{t("common.loading")}</p>}
        {data && <KeyList keys={data.items} onChange={reload} />}
      </SectionCard>
      <SectionCard title={t("settings.keys.new")}>
        <form className="flex flex-col gap-3" onSubmit={create}>
          <FormRow label={t("settings.keys.name")}>
            <Input
              required
              maxLength={100}
              autoComplete="off"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </FormRow>
          <FormRow label={t("people.role")} hint={t(`roles.hint.${role}`)}>
            <Select
              value={role}
              onValueChange={(value) => setRole(value as Role)}
              options={roles
                .filter((one) => atLeast(me.role, one))
                .map((one) => ({ value: one, label: t(`roles.name.${one}`) }))}
            />
          </FormRow>
          <FormRow label={t("settings.keys.lasts")}>
            <Select
              value={days}
              onValueChange={(value) =>
                setDays(value as (typeof LASTS)[number])
              }
              options={LASTS.map((value) => ({
                value,
                label: t(`settings.keys.for.${value}`),
              }))}
            />
          </FormRow>
          <FormRow
            label={t("settings.keys.addresses")}
            hint={t("settings.keys.addressesHint")}
          >
            <Textarea
              rows={2}
              value={addresses}
              onChange={(event) => setAddresses(event.target.value)}
            />
          </FormRow>
          {failed && <ErrorLine>{failed}</ErrorLine>}
          <FormActions>
            <Button type="submit" variant="primary" busy={busy}>
              {t("settings.keys.create")}
            </Button>
          </FormActions>
        </form>
      </SectionCard>
      <SectionCard title={t("downloads.title")}>
        <CopyLine value={`freshboot login ${window.location.origin}`} wrap />
        <FormActions>
          <a href="/downloads" className={buttonVariants()}>
            <DownloadIcon />
            {t("downloads.download")}
          </a>
        </FormActions>
      </SectionCard>
      <SecretDialog
        title={t("settings.keys.secretTitle")}
        hint={t("settings.keys.secretHint")}
        value={secret}
        onClose={() => setSecret(null)}
      />
    </>
  );
}
