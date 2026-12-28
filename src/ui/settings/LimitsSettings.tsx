import { useTranslation } from "react-i18next";
import { FormRow } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { formatSize } from "@/lib/format";
import { Loading, NumberRow, SwitchRow } from "@/settings/SettingRows";
import { useSettings } from "@/settings/use-settings";

/** Stands for null, since a Select has no empty value. */
const EVERY_SIZE = 0;
const SIZES_MB = [2048, 4096, 8192, 16_384];

/** Also what somebody set with the API. */
const memoryChoices = (now: number | null) =>
  [...new Set([EVERY_SIZE, ...SIZES_MB, now ?? EVERY_SIZE])].sort(
    (a, b) => a - b,
  );

export function LimitsSettings() {
  const { t } = useTranslation();
  const { settings, error, save } = useSettings();
  if (!settings) return <Loading error={error} />;
  const row = { settings, save };
  return (
    <>
      <SectionCard title={t("settings.sections.limits")}>
        <NumberRow
          {...row}
          name="machines.perPerson"
          label={t("settings.limits.perPerson")}
          hint={t("settings.limits.queueHint")}
        />
        <NumberRow
          {...row}
          name="machines.total"
          label={t("settings.limits.total")}
        />
        <NumberRow
          {...row}
          name="machines.maxMinutes"
          label={t("settings.limits.maxMinutes")}
          hint={t("settings.limits.maxMinutesHint")}
        />
        <NumberRow
          {...row}
          name="machines.idleMinutes"
          label={t("settings.limits.idleMinutes")}
          hint={t("settings.limits.idleMinutesHint")}
        />
        <NumberRow
          {...row}
          name="machines.keyIdleMinutes"
          label={t("settings.limits.keyIdleMinutes")}
          hint={t("settings.limits.keyIdleMinutesHint")}
        />
        <NumberRow
          {...row}
          name="apps.maxFileMb"
          label={t("settings.limits.maxFileMb")}
        />
        <NumberRow
          {...row}
          name="apps.maxStorageGb"
          label={t("settings.limits.maxStorageGb")}
          hint={t("settings.limits.maxStorageHint")}
        />
        <NumberRow
          {...row}
          name="apps.pullRequestDays"
          label={t("settings.limits.pullRequestDays")}
          hint={t("settings.limits.pullRequestDaysHint")}
        />
      </SectionCard>
      <SectionCard title={t("settings.members.title")}>
        <p className="text-fg-dim">{t("settings.members.hint")}</p>
        <NumberRow
          {...row}
          name="members.perPerson"
          label={t("settings.limits.perPerson")}
          hint={t("settings.members.emptyHint")}
        />
        <NumberRow
          {...row}
          name="members.maxMinutes"
          label={t("settings.limits.maxMinutes")}
          hint={t("settings.members.emptyHint")}
        />
        <FormRow label={t("settings.members.memory")}>
          <Select
            value={String(settings["members.maxMemoryMb"] ?? EVERY_SIZE)}
            onValueChange={(value) =>
              void save({ "members.maxMemoryMb": Number(value) || null })
            }
            options={memoryChoices(settings["members.maxMemoryMb"]).map(
              (mb) => ({
                value: String(mb),
                label: mb
                  ? formatSize(mb * 1024 ** 2)
                  : t("settings.members.everySize"),
              }),
            )}
          />
        </FormRow>
        <SwitchRow
          {...row}
          name="members.windows"
          label={t("settings.members.windows")}
        />
        <SwitchRow
          {...row}
          name="members.links"
          label={t("settings.members.links")}
          hint={t("settings.members.linksHint")}
        />
        <SwitchRow
          {...row}
          name="members.shareOutside"
          label={t("settings.members.shareOutside")}
          hint={t("settings.members.shareOutsideHint")}
        />
      </SectionCard>
      <SectionCard title={t("settings.results.title")}>
        <SwitchRow
          {...row}
          name="results.record"
          label={t("settings.results.record")}
          hint={t("settings.results.recordHint")}
        />
        <NumberRow
          {...row}
          name="results.keepDays"
          label={t("settings.results.keepDays")}
          hint={t("settings.results.keepHint")}
        />
        <NumberRow
          {...row}
          name="results.maxStorageGb"
          label={t("settings.results.maxStorageGb")}
          hint={t("settings.results.storageHint")}
        />
      </SectionCard>
    </>
  );
}
