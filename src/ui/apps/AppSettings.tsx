import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDeleteApp } from "@/apps/actions";
import { Button } from "@/components/button";
import { FormActions, FormRow } from "@/components/form-row";
import { TrashIcon } from "@/components/icons";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { Switch } from "@/components/switch";
import { live } from "@/data/live";
import { ask, send } from "@/lib/api";
import { formatSize } from "@/lib/format";
import { DraftField } from "@/settings/DraftField";
import { attempt } from "@/settings/save";
import {
  App,
  defaultOpenSettings,
  type AppChange,
  type OpenSettings,
} from "@/types/apps";

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** How a system installs this app and what is opened after it. */
function Install({ app }: { app: App }) {
  const { t } = useTranslation();
  const systems = live.use((state) => state.systems) ?? [];
  const [chosen, setChosen] = useState<string | null>(null);
  const system =
    chosen ?? app.covers.find((id) => systems.some((s) => s.id === id));
  const own = system === undefined ? undefined : app.install[system];
  const settings = own ?? defaultOpenSettings;
  const path = `/apps/${app.id}/install/${system}`;
  const save = (change: Partial<OpenSettings>) =>
    attempt(t, () => ask("PUT", path, { ...settings, ...change }, App));
  return (
    <SectionCard title={t("apps.install.title")} className="shrink-0">
      <p className="text-fg-dim">{t("apps.install.hint")}</p>
      <FormRow label={t("apps.install.system")}>
        <Select
          value={system ?? ""}
          onValueChange={setChosen}
          placeholder={t("common.selectOption")}
          options={systems.map(({ id, name }) => ({
            value: id,
            label: app.install[id] ? t("apps.install.changed", { name }) : name,
          }))}
        />
      </FormRow>
      {system !== undefined && (
        // Another system starts its fields over.
        <div key={system} className="flex flex-col gap-3">
          <FormRow
            label={t("apps.install.mode")}
            hint={t(`apps.install.modeHint.${settings.mode}`)}
          >
            <Select
              value={settings.mode}
              onValueChange={(mode) =>
                void save({ mode: mode as OpenSettings["mode"] })
              }
              options={[
                { value: "quiet", label: t("apps.install.quiet") },
                { value: "manual", label: t("apps.install.manual") },
                { value: "copy", label: t("apps.install.copy") },
              ]}
            />
          </FormRow>
          <FormRow
            label={t("apps.install.arguments")}
            hint={t("apps.install.argumentsHint")}
          >
            <DraftField
              lines
              value={settings.arguments.join("\n")}
              onSave={(text) => save({ arguments: lines(text) })}
            />
          </FormRow>
          <FormRow
            label={t("apps.install.open")}
            hint={t("apps.install.openHint")}
          >
            <DraftField
              value={settings.open ?? ""}
              onSave={(open) => save({ open: open.trim() || null })}
            />
          </FormRow>
          <FormRow
            label={t("apps.install.wait")}
            hint={t("apps.install.waitHint")}
          >
            <DraftField
              type="number"
              min={1}
              max={600}
              value={String(settings.waitSeconds)}
              onSave={(value) => save({ waitSeconds: Number(value) })}
            />
          </FormRow>
          {own && (
            <FormActions>
              <Button
                onClick={() => void attempt(t, () => send("DELETE", path))}
              >
                {t("apps.install.reset")}
              </Button>
            </FormActions>
          )}
        </div>
      )}
    </SectionCard>
  );
}

export function AppSettings({ app }: { app: App }) {
  const { t } = useTranslation();
  const remove = useDeleteApp();
  const change = (body: AppChange) =>
    attempt(t, () => ask("PATCH", `/apps/${app.id}`, body, App));
  return (
    <>
      <Install app={app} />
      <SectionCard title={t("apps.settings.title")} className="shrink-0">
        <FormRow label={t("apps.settings.name")}>
          <DraftField value={app.name} onSave={(name) => change({ name })} />
        </FormRow>
        <FormRow label={t("apps.private")}>
          <Switch
            checked={app.private}
            onCheckedChange={(isPrivate) => void change({ private: isPrivate })}
          />
        </FormRow>
        <FormRow
          label={t("apps.settings.keep")}
          hint={t("apps.settings.keepHint")}
        >
          <DraftField
            type="number"
            min={1}
            max={1000}
            value={app.keepBuilds === null ? "" : String(app.keepBuilds)}
            onSave={(value) =>
              change({ keepBuilds: value.trim() ? Number(value) : null })
            }
          />
        </FormRow>
        <FormRow label={t("apps.size")}>
          <p>{formatSize(app.size)}</p>
        </FormRow>
        <FormActions>
          <Button variant="danger" onClick={() => void remove(app)}>
            <TrashIcon />
            {t("apps.delete")}
          </Button>
        </FormActions>
      </SectionCard>
    </>
  );
}
