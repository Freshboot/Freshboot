import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { FormRow } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { live } from "@/data/live";
import { DraftField } from "@/settings/DraftField";
import { Loading } from "@/settings/SettingRows";
import { useSettings } from "@/settings/use-settings";
import { NetworkAllow, type AllowEntry } from "@/types/network";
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

const allowLines = (entries: AllowEntry[]) =>
  entries
    .map(({ address, ports }) =>
      ports.length ? `${address} ${ports.join(",")}` : address,
    )
    .join("\n");

/** Private addresses, for every machine and for the machines of single apps. */
function AllowRows({
  allow,
  onSave,
}: {
  allow: AllowEntry[];
  onSave: (allow: AllowEntry[]) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const apps = live.use((state) => state.apps) ?? [];
  /** Apps that were picked and have no address yet. */
  const [picked, setPicked] = useState<string[]>([]);
  const listed = [
    ...new Set([...allow.flatMap(({ app }) => app ?? []), ...picked]),
  ];
  const others = apps.filter(({ id }) => !listed.includes(id));
  const saveFor = (app: string | undefined, text: string) => {
    const entries = parseAllow(text);
    if (!entries) {
      toast.error(t("settings.network.badLine"));
      return Promise.resolve(false);
    }
    return onSave([
      ...allow.filter((entry) => entry.app !== app),
      ...entries.map((entry) => (app ? { ...entry, app } : entry)),
    ]);
  };
  const field = (app: string | undefined) => (
    <DraftField
      lines
      value={allowLines(allow.filter((entry) => entry.app === app))}
      onSave={(text) => saveFor(app, text)}
    />
  );
  return (
    <>
      <p className="text-small text-warn">
        {t("settings.network.allowWarning")}
      </p>
      <FormRow
        label={t("settings.network.allow")}
        hint={t("settings.network.allowHint")}
      >
        {field(undefined)}
      </FormRow>
      {listed.map((id) => (
        <FormRow
          key={id}
          label={t("settings.network.allowFor", {
            app:
              apps.find((app) => app.id === id)?.name ??
              t("settings.network.goneApp"),
          })}
        >
          {field(id)}
        </FormRow>
      ))}
      {others.length > 0 && (
        <FormRow label={t("settings.network.addApp")}>
          <Select
            value=""
            placeholder={t("settings.network.pickApp")}
            onValueChange={(id) => setPicked([...picked, id])}
            options={others.map(({ id, name }) => ({ value: id, label: name }))}
          />
        </FormRow>
      )}
    </>
  );
}

export function NetworkSettings() {
  const { t } = useTranslation();
  const { settings, error, save } = useSettings();
  if (!settings) return <Loading error={error} />;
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
      <AllowRows
        allow={settings["network.allow"]}
        onSave={(next) => save({ "network.allow": next })}
      />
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
