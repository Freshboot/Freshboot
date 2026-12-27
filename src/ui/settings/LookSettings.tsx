import { useTranslation } from "react-i18next";
import { Button, ButtonGroup } from "@/components/button";
import { FormActions, FormRow } from "@/components/form-row";
import { AccentPicker, UiFontPicker } from "@/components/look-controls";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { useConfirm } from "@/components/surface/surface-hooks";
import { ThemeEditor } from "@/components/theme-editor";
import { useTheme } from "@/components/use-theme";
import { saveLookChoice, useLookChoice } from "@/look/theme-choice";
import {
  groupThemes,
  resolveTheme,
  themeLabel,
  useThemes,
} from "@/look/theme-registry";
import { setAccent } from "@/theme/accent";
import { DENSITIES, TOKENS_BY_NAME, type Density } from "@/theme/tokens";
import { setUiFont, useUiFont } from "@/theme/ui-font";

export function LookSettings() {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const { theme, accent, mode, density, setTheme } = useTheme();
  const themes = useThemes();
  const uiFont = useUiFont();
  const { own } = useLookChoice();
  const shown = resolveTheme(theme, own);
  const themeAccent = String(
    shown.tokens.accent ?? TOKENS_BY_NAME.get("accent")?.[mode],
  );

  const makeOwn = () => {
    saveLookChoice({
      own: own ?? {
        format: 1,
        name: t("settings.look.ownName"),
        base: shown.mode,
        tokens: shown.tokens,
      },
    });
    setTheme("own");
  };
  const removeOwn = async () => {
    const yes = await confirm({
      title: t("settings.look.removeTitle"),
      confirmLabel: t("common.delete"),
    });
    if (!yes) return;
    setTheme("system");
    saveLookChoice({ own: null });
  };

  return (
    <>
      <SectionCard title={t("settings.sections.look")}>
        <FormRow
          label={t("themeEditor.theme")}
          hint={t("settings.look.browserHint")}
        >
          <Select
            value={theme}
            onValueChange={(value) => setTheme(value)}
            searchable={false}
            options={[
              { value: "system", label: t("settings.look.system") },
              ...groupThemes(themes, t).flatMap((group) =>
                group.themes.map((one) => ({
                  value: one.id,
                  label: themeLabel(one, t),
                  group: group.label,
                })),
              ),
            ]}
          />
        </FormRow>
        <FormRow label={t("accent.label")}>
          <AccentPicker
            value={accent}
            onChange={(next) => setAccent(next, true)}
            themeAccent={themeAccent}
          />
        </FormRow>
        <FormRow label={t("themeEditor.density")}>
          <ButtonGroup<Density>
            value={density}
            onChange={(next) => saveLookChoice({ density: next })}
            items={DENSITIES.map((value) => ({
              value,
              label: t(`themeEditor.densities.${value}`),
            }))}
          />
        </FormRow>
        <FormRow label={t("uiFont.label")}>
          <UiFontPicker
            value={uiFont}
            onChange={(next) => setUiFont(next, true)}
          />
        </FormRow>
        <FormActions>
          {theme === "own" ? (
            <Button onClick={() => void removeOwn()}>
              {t("settings.look.removeOwn")}
            </Button>
          ) : (
            <Button onClick={makeOwn}>
              {own ? t("settings.look.editOwn") : t("settings.look.makeOwn")}
            </Button>
          )}
        </FormActions>
      </SectionCard>
      {theme === "own" && own && (
        <SectionCard title={t("settings.look.own")}>
          <ThemeEditor
            value={own}
            onChange={(next) => saveLookChoice({ own: next })}
            density={density}
            onDensityChange={(next) => saveLookChoice({ density: next })}
          />
        </SectionCard>
      )}
    </>
  );
}
