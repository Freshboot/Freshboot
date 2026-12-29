import i18n from "i18next";

/** A size like "3.1 MB", in steps of 1024. */
export function formatSize(bytes: number): string {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"];
  let value = bytes;
  let at = 0;
  while (value >= 1024 && at < units.length - 1) {
    value /= 1024;
    at += 1;
  }
  return new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: units[at],
    unitDisplay: at ? "short" : "long",
    maximumFractionDigits: value < 10 && at ? 1 : 0,
  }).format(value);
}

/** A time of day in the app's language, like "2:05:09 PM". */
export function formatTime(value: Date | string | number): string {
  return new Intl.DateTimeFormat(i18n.language, { timeStyle: "medium" }).format(
    new Date(value),
  );
}

/** A date and time in the app's language, like "Jan 5, 2026, 2:05 PM". */
export function formatDateTime(value: Date | string | number): string {
  return new Intl.DateTimeFormat(i18n.language, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

export function formatDate(value: Date | string | number): string {
  return new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium" }).format(
    new Date(value),
  );
}

const PART = [
  [3600, "hour"],
  [60, "minute"],
] as const;

/** How long something took or lasts, like "0.6s", "42s" or "3m 5s". */
export function formatDuration(ms: number): string {
  const unit = (value: number, name: string, digits = 0) =>
    new Intl.NumberFormat(i18n.language, {
      style: "unit",
      unit: name,
      unitDisplay: "narrow",
      maximumFractionDigits: digits,
    }).format(value);
  if (ms < 10_000) return unit(Math.max(0, ms) / 1000, "second", 1);
  let seconds = Math.floor(ms / 1000);
  const parts: string[] = [];
  for (const [size, name] of PART) {
    if (seconds < size) continue;
    parts.push(unit(Math.floor(seconds / size), name));
    seconds %= size;
  }
  if (seconds && parts.length < 2) parts.push(unit(seconds, "second"));
  return parts.join(" ");
}
