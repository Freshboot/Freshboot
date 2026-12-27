import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { FormRow } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { DraftField } from "@/settings/DraftField";
import { Loading } from "@/settings/SettingRows";
import { useSettings } from "@/settings/use-settings";
import { NetworkAllow } from "@/types/network";
import type { Settings } from "@/types/settings";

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
