import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ErrorLine, FormRow } from "@/components/form-row";
import { SlidersIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { LoadingState } from "@/components/loading-state";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/popover";
import { Select } from "@/components/select";
import { Switch } from "@/components/switch";
import { ask, get } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { PhoneSettings as Settings } from "@/types/host-protocol";
import { parsePlace, placeText } from "./place";

/** The sizes Android offers itself. */
const TEXT_SIZES = [0.85, 1, 1.15, 1.3, 1.5, 1.8, 2];

/** Long and short words, other alphabets, right to left. */
const LANGUAGES = [
  "en-US",
  "en-GB",
  "ar-EG",
  "de-DE",
  "es-ES",
  "fr-FR",
  "he-IL",
  "hi-IN",
  "it-IT",
  "ja-JP",
  "ko-KR",
  "nl-NL",
  "pl-PL",
  "pt-BR",
  "ru-RU",
  "tr-TR",
  "uk-UA",
  "zh-CN",
  "zh-TW",
];

function Fields({ machine }: { machine: string }) {
  const { t, i18n } = useTranslation();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [place, setPlace] = useState("");
  const [badPlace, setBadPlace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const path = `/machines/${machine}/phone`;

  useEffect(() => {
    const stop = new AbortController();
    get(path, Settings, stop.signal).then(
      (now) => {
        setSettings(now);
        setPlace(placeText(now.location));
      },
      (problem: unknown) => {
        if (!stop.signal.aborted) setFailed(errorText(t, problem));
      },
    );
    return () => stop.abort();
  }, [path, t]);

  const set = async (wanted: Settings) => {
    setBusy(true);
    setFailed(null);
    try {
      // What the phone answers is shown, not what was asked for.
      setSettings(await ask("PATCH", path, wanted, Settings));
    } catch (problem) {
      setFailed(errorText(t, problem));
    } finally {
      setBusy(false);
    }
  };

  if (!settings) {
    return failed ? <ErrorLine>{failed}</ErrorLine> : <LoadingState />;
  }
  const { dark, fontScale, locale } = settings;
  const names = new Intl.DisplayNames(i18n.language, { type: "language" });
  const sizes = new Set([...TEXT_SIZES, ...(fontScale ? [fontScale] : [])]);
  const languages = new Set([...LANGUAGES, ...(locale ? [locale] : [])]);
  return (
    <>
      <FormRow label={t("screen.phone.dark")}>
        <Switch
          checked={dark ?? false}
          disabled={busy}
          onCheckedChange={(next) => void set({ dark: next })}
        />
      </FormRow>
      <FormRow label={t("screen.phone.text")}>
        <Select
          value={fontScale}
          disabled={busy}
          onValueChange={(next) => void set({ fontScale: Number(next) })}
          options={[...sizes]
            .sort((a, b) => a - b)
            .map((size) => ({
              value: String(size),
              label: `${Math.round(size * 100)}%`,
            }))}
        />
      </FormRow>
      <FormRow label={t("screen.phone.language")}>
        <Select
          value={locale}
          disabled={busy}
          onValueChange={(next) => void set({ locale: next })}
          options={[...languages].map((tag) => ({
            value: tag,
            label: names.of(tag) ?? tag,
          }))}
        />
      </FormRow>
      <form
        className="flex flex-col items-start gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const location = parsePlace(place);
          setBadPlace(!location);
          if (location) void set({ location });
        }}
      >
        <FormRow
          className="w-full"
          label={t("screen.phone.location")}
          hint={t("screen.phone.locationHint")}
          error={badPlace && t("screen.phone.badLocation")}
        >
          <Input
            autoComplete="off"
            maxLength={60}
            placeholder="52.5200, 13.4050"
            value={place}
            onChange={(event) => {
              setPlace(event.target.value);
              setBadPlace(false);
            }}
          />
        </FormRow>
        <Button type="submit" disabled={busy || !place}>
          {t("screen.phone.setLocation")}
        </Button>
      </form>
      {failed && <ErrorLine>{failed}</ErrorLine>}
    </>
  );
}

/** What an app on a phone has to get along with. */
export function PhoneSettings({
  machine,
  disabled,
  onClosed,
}: {
  machine: string;
  disabled: boolean;
  onClosed: (event: Event) => void;
}) {
  const { t } = useTranslation();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t("screen.phone.title")}
          title={t("screen.phone.title")}
          disabled={disabled}
        >
          <SlidersIcon />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={t("screen.phone.title")}
        className="flex flex-col gap-3"
        onCloseAutoFocus={onClosed}
      >
        <Fields machine={machine} />
      </PopoverContent>
    </Popover>
  );
}
