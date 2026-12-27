import { useTranslation } from "react-i18next";
import { ErrorLine, FormRow } from "@/components/form-row";
import { Switch } from "@/components/switch";
import { DraftField } from "@/settings/DraftField";
import type { KeyOf, Save } from "@/settings/use-settings";
import type { Settings } from "@/types/settings";

export function Loading({ error }: { error: string | null }) {
  const { t } = useTranslation();
  if (error) return <ErrorLine>{error}</ErrorLine>;
  return <p role="status">{t("common.loading")}</p>;
}

export function NumberRow({
  name,
  label,
  hint,
  min = 1,
  settings,
  save,
}: {
  /** One that can be null has an empty field for that. */
  name: KeyOf<number | null>;
  label: string;
  hint?: string;
  min?: number;
  settings: Settings;
  save: Save;
}) {
  const value = settings[name];
  return (
    <FormRow label={label} hint={hint}>
      <DraftField
        type="number"
        min={min}
        value={value === null ? "" : String(value)}
        onSave={(typed) =>
          save({ [name]: typed.trim() === "" ? null : Number(typed) })
        }
      />
    </FormRow>
  );
}

export function SwitchRow({
  name,
  label,
  hint,
  settings,
  save,
}: {
  name: KeyOf<boolean>;
  label: string;
  hint?: string;
  settings: Settings;
  save: Save;
}) {
  return (
    <FormRow label={label} hint={hint}>
      <Switch
        checked={settings[name]}
        onCheckedChange={(on) => void save({ [name]: on })}
      />
    </FormRow>
  );
}
