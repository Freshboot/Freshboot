import { useTranslation } from "react-i18next";
import { FormRow } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { DraftField } from "@/settings/DraftField";
import {
  DiagnosticsCard,
  MetricsCard,
  StatusCard,
} from "@/settings/StatusCards";
import { WebhookCard } from "@/settings/WebhookCard";
import { Loading, NumberRow, SwitchRow } from "@/settings/SettingRows";
import { useSettings } from "@/settings/use-settings";

export function ServerSettings() {
  const { t } = useTranslation();
  const { settings, error, save } = useSettings();
  if (!settings) return <Loading error={error} />;
  const row = { settings, save };
  return (
    <>
      <StatusCard />
      <SectionCard
        title={t("settings.server.address")}
        help={{ core: "https" }}
      >
        <FormRow
          label={t("settings.server.publicUrl")}
          hint={t("settings.server.publicUrlHint")}
        >
          <DraftField
            type="url"
            placeholder="https://freshboot.example.com"
            value={settings["server.publicUrl"] ?? ""}
            onSave={(url) => save({ "server.publicUrl": url.trim() || null })}
          />
        </FormRow>
      </SectionCard>
      <SectionCard title={t("settings.sharing.title")}>
        <SwitchRow
          {...row}
          name="sharing.guests"
          label={t("settings.sharing.guests")}
          hint={t("settings.sharing.guestsHint")}
        />
        {settings["sharing.guests"] && (
          <SwitchRow
            {...row}
            name="sharing.freshForAnyone"
            label={t("settings.sharing.fresh")}
            hint={t("settings.sharing.freshHint")}
          />
        )}
        <NumberRow
          {...row}
          name="sharing.maxDays"
          label={t("settings.sharing.maxDays")}
          hint={t("settings.sharing.maxDaysHint")}
        />
      </SectionCard>
      <WebhookCard path="/webhook" />
      <DiagnosticsCard />
      <MetricsCard />
    </>
  );
}
