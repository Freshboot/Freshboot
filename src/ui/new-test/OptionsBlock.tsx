import { useTranslation } from "react-i18next";
import { ErrorLine, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { AdvancedBlock } from "@/components/section-card";
import { Select } from "@/components/select";
import { Switch } from "@/components/switch";
import { useLoad } from "@/data/use-load";
import { formatSize } from "@/lib/format";
import type { Build } from "@/types/apps";
import type { SystemOffer } from "@/types/tests";
import { parseOwn } from "@/network/conditions";
import { ConditionFields } from "@/network/ConditionFields";
import { InstallChoice } from "./InstallChoice";
import {
  hostsFor,
  type Options,
  type StartConnection,
  type StartNetwork,
} from "./options";
import { ResultOptions } from "@/types/results";

const CONNECTIONS = [
  "normal",
  "slow3g",
  "4g",
  "badWifi",
  "satellite",
  "own",
] as const;
/** A Select has no empty value. */
const ANY_HOST = "any";
const MINUTES = [10, 30, 60];

/** Everything about a test that has a good default. Closed until asked for. */
export function OptionsBlock({
  options,
  onChange,
  systems,
  build,
  name,
}: {
  options: Options;
  onChange: (options: Options) => void;
  /** The chosen ones. */
  systems: SystemOffer[];
  build: Build | null;
  /** What the test is called when nobody types a name. */
  name: string;
}) {
  const { t } = useTranslation();
  const set = (change: Partial<Options>) => onChange({ ...options, ...change });
  const server = useLoad("/result-options", ResultOptions, [
    "settings.changed",
  ]);
  const hosts = hostsFor(systems);
  const off = server.data?.record === false;
  return (
    <AdvancedBlock title={t("newTest.options")} className="shrink-0">
      <FormRow label={t("newTest.name")}>
        <Input
          maxLength={100}
          autoComplete="off"
          value={options.name}
          placeholder={name}
          onChange={(event) => set({ name: event.target.value })}
        />
      </FormRow>
      {systems
        .filter(({ sizes }) => sizes.length > 1)
        .map(({ id, name: system, sizes }) => (
          <FormRow key={id} label={t("newTest.size", { system })}>
            <Select
              value={String(options.sizes[id] ?? 0)}
              onValueChange={(at) =>
                set({ sizes: { ...options.sizes, [id]: Number(at) } })
              }
              options={sizes.map(({ cpus, memoryMb }, at) => ({
                value: String(at),
                label: t("newTest.sizeOf", {
                  count: cpus,
                  memory: formatSize(memoryMb * 1024 * 1024),
                }),
              }))}
            />
          </FormRow>
        ))}
      {build && build.url === null && (
        <InstallChoice
          build={build}
          systems={systems}
          value={options.install}
          onChange={(install) => set({ install })}
        />
      )}
      <FormRow label={t("newTest.network")} hint={t("newTest.networkHint")}>
        <Select
          value={options.network}
          onValueChange={(next) => set({ network: next as StartNetwork })}
          options={[
            { value: "default", label: t("newTest.networkDefault") },
            { value: "internet", label: t("newTest.networkInternet") },
            { value: "off", label: t("newTest.networkOff") },
          ]}
        />
      </FormRow>
      {options.network !== "off" && (
        <FormRow label={t("newTest.connection")}>
          <Select
            value={options.connection}
            onValueChange={(next) =>
              set({ connection: next as StartConnection })
            }
            options={CONNECTIONS.map((name) => ({
              value: name,
              label: t(`network.choices.${name}`),
            }))}
          />
        </FormRow>
      )}
      {options.network !== "off" && options.connection === "own" && (
        <>
          <ConditionFields
            values={options.own}
            onChange={(own) => set({ own })}
          />
          {!parseOwn(options.own) && (
            <ErrorLine>{t("network.badValues")}</ErrorLine>
          )}
        </>
      )}
      {hosts.length > 1 && (
        <FormRow label={t("newTest.host")} hint={t("newTest.hostHint")}>
          <Select
            value={
              hosts.some(({ id }) => id === options.host)
                ? options.host
                : ANY_HOST
            }
            onValueChange={(next) =>
              set({ host: next === ANY_HOST ? "" : next })
            }
            options={[
              { value: ANY_HOST, label: t("newTest.hostAny") },
              ...hosts.map(({ id, name }) => ({ value: id, label: name })),
            ]}
          />
        </FormRow>
      )}
      <FormRow label={t("newTest.time")}>
        <Select
          value={String(options.minutes)}
          onValueChange={(next) => set({ minutes: Number(next) })}
          options={[
            { value: "0", label: t("newTest.timeLongest") },
            ...MINUTES.map((count) => ({
              value: String(count),
              label: t("newTest.minutes", { count }),
            })),
          ]}
        />
      </FormRow>
      <FormRow
        label={t("newTest.record")}
        hint={off ? t("newTest.recordOff") : undefined}
      >
        <Switch
          checked={options.record && !off}
          disabled={off}
          onCheckedChange={(record) => set({ record })}
        />
      </FormRow>
      <FormRow label={t("newTest.private")}>
        <Switch
          checked={options.private}
          onCheckedChange={(next) => set({ private: next })}
        />
      </FormRow>
    </AdvancedBlock>
  );
}
