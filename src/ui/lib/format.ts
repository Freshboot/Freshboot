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
