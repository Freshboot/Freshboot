import { useTranslation } from "react-i18next";
import { FormRow } from "@/components/form-row";
import { Select } from "@/components/select";
import { useLoad } from "@/data/use-load";
import { App, defaultOpenSettings, type Build } from "@/types/apps";
import { InstallMode } from "@/types/host-protocol";
import type { SystemOffer } from "@/types/tests";

/** Who installs the app: Freshboot, the person, or nobody. */
export function InstallChoice({
  build,
  systems,
  value,
  onChange,
}: {
  build: Build;
  /** The chosen ones. */
  systems: SystemOffer[];
  /** Null is what the app had last time. */
  value: InstallMode | null;
  onChange: (mode: InstallMode) => void;
}) {
  const { t } = useTranslation();
  const { data: app } = useLoad(`/apps/${build.app.id}`, App, ["app.changed"]);
  const last = new Set(
    systems.map(({ id }) => (app?.install[id] ?? defaultOpenSettings).mode),
  );
  const [only, second] = last;
  const mode = value ?? (second ? undefined : only);
  return (
    <FormRow
      label={t("apps.install.mode")}
      hint={
        mode ? t(`apps.install.modeHint.${mode}`) : t("newTest.installMixed")
      }
    >
      <Select
        value={mode ?? ""}
        placeholder={t("newTest.installAsBefore")}
        onValueChange={(next) => onChange(InstallMode.parse(next))}
        options={InstallMode.options.map((one) => ({
          value: one,
          label: t(`apps.install.${one}`),
        }))}
      />
    </FormRow>
  );
}
