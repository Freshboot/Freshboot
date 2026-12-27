import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ErrorLine, FormRow } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { Switch } from "@/components/switch";
import { useLoad } from "@/data/use-load";
import { ask } from "@/lib/api";
import { DraftField } from "@/settings/DraftField";
import { WebhookCard } from "@/settings/WebhookCard";
import { attempt } from "@/settings/save";
import { NetworkAllow } from "@/types/network";
import { Settings, type SettingsChange } from "@/types/settings";

type Save = (change: SettingsChange) => Promise<boolean>;

/** The server's settings and a way to change some of them. */
function useSettings() {
  const { t } = useTranslation();
  const { data, error, reload } = useLoad("/settings", Settings, [
    "settings.changed",
  ]);
  const save: Save = async (change) => {
    const done = await attempt(t, () =>
      ask("PATCH", "/settings", change, Settings),
    );
    reload();
    return done;
  };
  return { settings: data, error, save };
}

function Loading({ error }: { error: string | null }) {
  const { t } = useTranslation();
  if (error) return <ErrorLine>{error}</ErrorLine>;
  return <p role="status">{t("common.loading")}</p>;
}

type NumberKey =
  | "machines.perPerson"
  | "machines.total"
  | "machines.maxMinutes"
  | "machines.idleMinutes"
  | "apps.maxFileMb"
  | "apps.maxStorageGb"
  | "results.keepDays"
  | "results.maxStorageGb"
  | "sessions.idleDays"
  | "sessions.maxDays"
  | "sharing.maxDays";

function NumberRow({
  name,
  label,
  hint,
  settings,
  save,
}: {
  name: NumberKey;
  label: string;
  hint?: string;
  settings: Settings;
  save: Save;
}) {
  return (
    <FormRow label={label} hint={hint}>
      <DraftField
        type="number"
        min={1}
        value={String(settings[name])}
        onSave={(value) => save({ [name]: Number(value) })}
      />
    </FormRow>
  );
}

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
          name="apps.maxFileMb"
          label={t("settings.limits.maxFileMb")}
        />
        <NumberRow
          {...row}
          name="apps.maxStorageGb"
          label={t("settings.limits.maxStorageGb")}
          hint={t("settings.limits.maxStorageHint")}
        />
      </SectionCard>
      <SectionCard title={t("settings.results.title")}>
        <FormRow
          label={t("settings.results.record")}
          hint={t("settings.results.recordHint")}
        >
          <Switch
            checked={settings["results.record"]}
            onCheckedChange={(on) => void save({ "results.record": on })}
          />
        </FormRow>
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

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** "10.0.0.5" or "10.0.0.0/24 80,443" on each line. Null when one is wrong. */
function parseAllow(text: string) {
  const entries = lines(text).map((line) => {
    const [address = "", ...ports] = line.split(/[\s,]+/);
    return NetworkAllow.safeParse({ address, ports: ports.map(Number) });
  });
  return entries.every((entry) => entry.success)
    ? entries.map((entry) => entry.data)
    : null;
}

export function NetworkSettings() {
  const { t } = useTranslation();
  const { settings, error, save } = useSettings();
  if (!settings) return <Loading error={error} />;
  const allow = settings["network.allow"]
    .map(({ address, ports }) =>
      ports.length ? `${address} ${ports.join(",")}` : address,
    )
    .join("\n");
  return (
    <SectionCard title={t("settings.network.title")}>
      <FormRow
        label={t("settings.network.mode")}
        hint={t("settings.network.modeHint")}
      >
        <Select
          value={settings["network.mode"]}
          onValueChange={(mode) =>
            void save({ "network.mode": mode as Settings["network.mode"] })
          }
          options={[
            { value: "internet", label: t("settings.network.internet") },
            { value: "off", label: t("settings.network.off") },
          ]}
        />
      </FormRow>
      <FormRow
        label={t("settings.network.allow")}
        hint={t("settings.network.allowHint")}
      >
        <DraftField
          lines
          value={allow}
          onSave={(text) => {
            const entries = parseAllow(text);
            if (entries) return save({ "network.allow": entries });
            toast.error(t("settings.network.badLine"));
            return Promise.resolve(false);
          }}
        />
      </FormRow>
      <FormRow
        label={t("settings.network.block")}
        hint={t("settings.network.blockHint")}
      >
        <DraftField
          lines
          value={settings["network.block"].join("\n")}
          onSave={(text) => save({ "network.block": lines(text) })}
        />
      </FormRow>
      <FormRow
        label={t("settings.network.links")}
        hint={t("settings.network.linksHint")}
      >
        <DraftField
          lines
          value={settings["links.allow"].join("\n")}
          onSave={(text) => save({ "links.allow": lines(text) })}
        />
      </FormRow>
    </SectionCard>
  );
}

export function ServerSettings() {
  const { t } = useTranslation();
  const { settings, error, save } = useSettings();
  if (!settings) return <Loading error={error} />;
  const row = { settings, save };
  return (
    <>
      <SectionCard title={t("settings.server.address")}>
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
      <SectionCard title={t("settings.server.sessions")}>
        <NumberRow
          {...row}
          name="sessions.idleDays"
          label={t("settings.server.idleDays")}
          hint={t("settings.server.idleDaysHint")}
        />
        <NumberRow
          {...row}
          name="sessions.maxDays"
          label={t("settings.server.maxDays")}
          hint={t("settings.server.maxDaysHint")}
        />
      </SectionCard>
      <SectionCard title={t("settings.sharing.title")}>
        <FormRow
          label={t("settings.sharing.guests")}
          hint={t("settings.sharing.guestsHint")}
        >
          <Switch
            checked={settings["sharing.guests"]}
            onCheckedChange={(on) => void save({ "sharing.guests": on })}
          />
        </FormRow>
        {settings["sharing.guests"] && (
          <FormRow
            label={t("settings.sharing.fresh")}
            hint={t("settings.sharing.freshHint")}
          >
            <Switch
              checked={settings["sharing.freshForAnyone"]}
              onCheckedChange={(on) =>
                void save({ "sharing.freshForAnyone": on })
              }
            />
          </FormRow>
        )}
        <NumberRow
          {...row}
          name="sharing.maxDays"
          label={t("settings.sharing.maxDays")}
          hint={t("settings.sharing.maxDaysHint")}
        />
      </SectionCard>
      <WebhookCard path="/webhook" />
    </>
  );
}
