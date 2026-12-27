import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { TrashIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { List, ListRow, ListRowAction } from "@/components/list";
import { SecretDialog } from "@/components/secret-dialog";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { useConfirm } from "@/components/surface/surface-hooks";
import { Textarea } from "@/components/textarea";
import { atLeast, useMe } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask, send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { date } from "@/lib/time";
import { attempt } from "@/settings/save";
import { ApiKey, CreatedApiKey, roles, type Role } from "@/types/accounts";
import { pageOf } from "@/types/api";

const DAY_MS = 86_400_000;
const LASTS = ["0", "30", "90", "365"] as const;

export function KeysSettings() {
  const { t } = useTranslation();
  const me = useMe();
  const confirm = useConfirm();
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

  const remove = async (key: ApiKey) => {
    const yes = await confirm({
      title: t("settings.keys.deleteTitle", { name: key.name }),
      description: t("settings.keys.deleteHint"),
      confirmLabel: t("common.delete"),
    });
    if (!yes) return;
    await attempt(
      t,
      () => send("DELETE", `/keys/${key.id}`),
      t("settings.keys.deleted"),
    );
    reload();
  };

  return (
    <>
      <SectionCard title={t("settings.sections.keys")}>
        {error && <ErrorLine>{error}</ErrorLine>}
        {!data && !error && <p role="status">{t("common.loading")}</p>}
        {data && (
          <List
            label={t("settings.sections.keys")}
            empty={<p className="p-3 text-fg-dim">{t("settings.keys.none")}</p>}
          >
            {data.items.map((key) => (
              <ListRow
                key={key.id}
                title={key.name}
                detail={[
                  t(`roles.name.${key.role}`),
                  key.expiresAt
                    ? t("settings.keys.ends", { date: date(key.expiresAt) })
                    : t("settings.keys.never"),
                  key.lastUsedAt
                    ? t("settings.keys.used", { date: date(key.lastUsedAt) })
                    : t("settings.keys.unused"),
                ].join(" | ")}
                actions={
                  <ListRowAction
                    label={t("settings.keys.delete", { name: key.name })}
                    onClick={() => void remove(key)}
                  >
                    <TrashIcon />
                  </ListRowAction>
                }
              />
            ))}
          </List>
        )}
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
      <SecretDialog
        title={t("settings.keys.secretTitle")}
        hint={t("settings.keys.secretHint")}
        value={secret}
        onClose={() => setSecret(null)}
      />
    </>
  );
}
