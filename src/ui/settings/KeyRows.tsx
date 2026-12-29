import { useTranslation } from "react-i18next";
import { FormRow } from "@/components/form-row";
import { Select } from "@/components/select";
import { atLeast, useMe } from "@/data/session";
import { keyLasts, type KeyLasts } from "@/settings/key-lasts";
import { roles, type Role } from "@/types/accounts";

/** What a new key may do, at most what its owner may. */
export function KeyRoleRow({
  value,
  onChange,
}: {
  value: Role;
  onChange: (role: Role) => void;
}) {
  const { t } = useTranslation();
  const me = useMe();
  return (
    <FormRow label={t("people.role")} hint={t(`roles.hint.${value}`)}>
      <Select
        value={value}
        onValueChange={(role) => onChange(role as Role)}
        options={roles
          .filter((one) => atLeast(me.role, one))
          .map((one) => ({ value: one, label: t(`roles.name.${one}`) }))}
      />
    </FormRow>
  );
}

export function KeyLastsRow({
  value,
  onChange,
}: {
  value: KeyLasts;
  onChange: (days: KeyLasts) => void;
}) {
  const { t } = useTranslation();
  return (
    <FormRow label={t("settings.keys.lasts")}>
      <Select
        value={value}
        onValueChange={(days) => onChange(days as KeyLasts)}
        options={keyLasts.map((days) => ({
          value: days,
          label: t(`settings.keys.for.${days}`),
        }))}
      />
    </FormRow>
  );
}
