import * as React from "react";
import { useTranslation } from "react-i18next";
import { BrandLogo, BrandMenuButton } from "@/components/brand-logo";
import { OsLogo } from "@/components/os-logo";
import { UiFontPicker } from "@/components/look-controls";
import {
  AccentPicker,
  ColorField,
  ThemeSwatch,
} from "@/components/look-controls";
import { groupThemes, themeLabel, useThemes } from "@/look/theme-registry";
import { ACCENT_SWATCHES } from "@/theme/accent";
import { brandMarkUrl } from "@/theme/brand-mark";
import { THEME_PRESETS } from "@/theme/presets";
import { TOKENS_BY_NAME } from "@/theme/tokens";

const TILE = String(TOKENS_BY_NAME.get("content")!.dark);
const OS_LOGOS = ["windows", "debian", "ubuntu", "fedora", "android"];
const THEME_ACCENT = String(TOKENS_BY_NAME.get("accent")!.dark);
// A color that is not one of the swatches, to show the custom state.
const CUSTOM = String(
  THEME_PRESETS.find((preset) => preset.id === "dracula")!.theme.tokens.accent,
);

function Labeled({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-small text-fg-dim">{label}</span>
      {children}
    </div>
  );
}

/** Theme swatches, pickers in each state, the colored mark and OS logos. */
export function LookSamples() {
  const [accent, setAccent] = React.useState<string | null>(null);
  const [color, setColor] = React.useState(THEME_ACCENT);
  const [font, setFont] = React.useState<string | null>(null);
  const { t } = useTranslation();
  const themes = useThemes();
  return (
    <div className="flex flex-col gap-3">
      {groupThemes(themes, t).map((group) => (
        <Labeled key={group.label} label={group.label}>
          <div className="flex flex-wrap items-center gap-2">
            {group.themes.map((theme) => (
              <span
                key={theme.id}
                className="flex items-center gap-1 text-small"
              >
                <ThemeSwatch swatch={theme.swatch} />
                {themeLabel(theme, t)}
              </span>
            ))}
          </div>
        </Labeled>
      ))}
      <Labeled label="Accent: theme default">
        <AccentPicker
          value={accent}
          onChange={setAccent}
          themeAccent={THEME_ACCENT}
        />
      </Labeled>
      <Labeled label="Accent: a swatch">
        <AccentPicker
          value={ACCENT_SWATCHES[4]}
          onChange={() => {}}
          themeAccent={THEME_ACCENT}
        />
      </Labeled>
      <Labeled label="Accent: a custom color">
        <AccentPicker
          value={CUSTOM}
          onChange={() => {}}
          themeAccent={THEME_ACCENT}
        />
      </Labeled>
      <Labeled label="Color field">
        <div className="flex max-w-form-width">
          <ColorField label="Color" value={color} onChange={setColor} />
        </div>
      </Labeled>
      <Labeled label="Interface font">
        <div className="flex max-w-form-width">
          <UiFontPicker value={font} onChange={setFont} />
        </div>
      </Labeled>
      <Labeled label="Operating system logos">
        <div className="flex flex-wrap items-center gap-3">
          {OS_LOGOS.map((id) => (
            <span key={id} className="flex items-center gap-1 text-small">
              <OsLogo id={id} />
              {id}
            </span>
          ))}
        </div>
      </Labeled>
      <Labeled label="Logo in an accent">
        <div className="flex items-center gap-2">
          <BrandMenuButton aria-label="Pages" />
          <BrandLogo />
          {ACCENT_SWATCHES.slice(1, 5).map((swatch) => (
            <img
              key={swatch}
              alt=""
              src={brandMarkUrl(TILE, swatch)}
              className="size-control"
            />
          ))}
        </div>
      </Labeled>
    </div>
  );
}
