import type { TFunction } from "i18next";
import {
  NetworkConditions,
  networkPresets,
  type NetworkPreset,
} from "@/types/network";
import type { Machine } from "@/types/tests";

export type Network = Machine["network"];

export const presets = Object.keys(networkPresets) as NetworkPreset[];

export type NetworkChoice = "normal" | NetworkPreset | "off" | "own";

const same = (a: NetworkConditions, b: NetworkConditions) => {
  const text = (conditions: NetworkConditions) =>
    JSON.stringify(
      Object.entries(conditions)
        .filter(([, value]) => value !== undefined && value !== false)
        .sort(),
    );
  return text(a) === text(b);
};

/** Which entry of the menu a network is. */
export function choiceOf({ mode, conditions }: Network): NetworkChoice {
  if (mode === "off") return "off";
  if (same(conditions, {})) return "normal";
  return (
    presets.find((name) => same(conditions, networkPresets[name])) ?? "own"
  );
}

/** The network of an entry of the menu. */
export function networkOf(choice: Exclude<NetworkChoice, "own">): Network {
  if (choice === "off") return { mode: "off", conditions: {} };
  return {
    mode: "internet",
    conditions: choice === "normal" ? {} : { ...networkPresets[choice] },
  };
}

/** The values of a connection in words, one for each. */
export function conditionWords(
  t: TFunction,
  {
    offline,
    delayMs,
    jitterMs,
    lossPercent,
    downKbps,
    upKbps,
  }: NetworkConditions,
): string[] {
  return [
    offline && t("network.words.offline"),
    delayMs && t("network.words.delay", { ms: delayMs }),
    jitterMs && t("network.words.jitter", { ms: jitterMs }),
    lossPercent && t("network.words.loss", { percent: lossPercent }),
    downKbps && t("network.words.down", { kbps: downKbps }),
    upKbps && t("network.words.up", { kbps: upKbps }),
  ].filter((word) => typeof word === "string");
}

/** What is active, in one or two words. Null when nothing is. */
export function networkLabel(t: TFunction, network: Network): string | null {
  const choice = choiceOf(network);
  return choice === "normal" ? null : t(`network.choices.${choice}`);
}

export const ownFields = [
  "delayMs",
  "jitterMs",
  "lossPercent",
  "downKbps",
  "upKbps",
] as const;
export type OwnValues = Record<(typeof ownFields)[number], string>;

export const ownValuesOf = (conditions: NetworkConditions): OwnValues =>
  Object.fromEntries(
    ownFields.map((field) => [field, String(conditions[field] ?? "")]),
  ) as OwnValues;

/** Conditions from what was typed. Null when a value can't be. */
export function parseOwn(values: OwnValues): NetworkConditions | null {
  const typed = ownFields.flatMap((field) => {
    const text = values[field].trim();
    return text && Number(text) !== 0 ? [[field, Number(text)]] : [];
  });
  const result = NetworkConditions.safeParse(Object.fromEntries(typed));
  return result.success ? result.data : null;
}
