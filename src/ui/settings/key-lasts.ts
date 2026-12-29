/** How many days a new key works. "0" is without an end. */
export const keyLasts = ["0", "30", "90", "365"] as const;
export type KeyLasts = (typeof keyLasts)[number];

const DAY_MS = 86_400_000;

export const endOfKey = (days: KeyLasts): string | null =>
  days === "0"
    ? null
    : new Date(Date.now() + Number(days) * DAY_MS).toISOString();
