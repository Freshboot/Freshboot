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
import { Textarea } from "@/components/textarea";
import { useMe } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { KeyList } from "@/settings/KeyList";
import { ApiKey, CreatedApiKey, type Role } from "@/types/accounts";
import { KeyLastsRow, KeyRoleRow } from "@/settings/KeyRows";
import { endOfKey, type KeyLasts } from "@/settings/key-lasts";
import { pageOf } from "@/types/api";

export function KeysSettings() {
  const { t } = useTranslation();
  const me = useMe();
  const { data, error, reload } = useLoad("/keys?limit=200", pageOf(ApiKey));
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>(me.role);
  const [days, setDays] = useState<KeyLasts>("90");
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
          expiresAt: endOfKey(days),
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
          <KeyRoleRow value={role} onChange={setRole} />
          <KeyLastsRow value={days} onChange={setDays} />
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
