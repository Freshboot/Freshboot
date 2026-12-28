import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/dialog";
import { ErrorLine } from "@/components/form-row";
import { Select } from "@/components/select";
import { live } from "@/data/live";
import { errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { buildHosts, gigabytes, lowDisk } from "@/lib/systems";
import type { SystemOffer } from "@/types/tests";
import { startBuild, systemPath } from "./api";
import { LicenseRows } from "./LicenseRows";
import { openLicenses } from "./licenses";
import { useLicenses } from "./use-licenses";
import { NO_CHOICE, sourceOf } from "./windows-source";
import { WindowsSource } from "./WindowsSource";

/** No host has this id. */
const ALL = "all hosts";

function BuildForm({
  system,
  host: wanted,
  onClose,
}: {
  system: SystemOffer;
  host?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const accepted = useLicenses();
  const hosts = buildHosts(system);
  const [chosen, setChosen] = useState(wanted ?? null);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState(NO_CHOICE);
  const known = live.use(({ hosts }) => hosts);
  const all = chosen === ALL && hosts.length > 1;
  const host = hosts.find(({ id }) => id === chosen) ?? hosts[0];
  const open = accepted ? openLicenses([system], accepted) : null;
  const isWindows = system.family === "windows";
  const source = isWindows ? sourceOf(choice) : undefined;
  const tight = lowDisk(system, all ? hosts : host ? [host] : [], known);
  const ready =
    host && source !== null && open?.every((license) => checked.has(license));

  const build = async () => {
    if (!host || !ready || source === null) return;
    setBusy(true);
    try {
      for (const { id } of all ? hosts : [host]) {
        await startBuild(id, system.id, { accepted: [...checked], source });
      }
      onClose();
      navigate(systemPath(system.id));
    } catch (problem) {
      setBusy(false);
      toast.error(errorText(t, problem));
    }
  };

  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        void build();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("build.title", { name: system.name })}</DialogTitle>
        <DialogDescription>
          {system.buildMb
            ? t("build.hintDisk", { gb: gigabytes(system.buildMb) })
            : t("build.hint")}
        </DialogDescription>
      </DialogHeader>
      {hosts.length > 1 && (
        <Select
          aria-label={t("build.host")}
          value={all ? ALL : host?.id}
          onValueChange={(id) => {
            setChosen(id);
            setChoice({ ...choice, name: "" });
          }}
          options={[
            ...hosts.map(({ id, name }) => ({ value: id, label: name })),
            { value: ALL, label: t("build.allHosts") },
          ]}
        />
      )}
      {!host && <p className="text-fg-dim">{t("build.noHost")}</p>}
      {tight.map(({ id, name, free }) => (
        <ErrorLine key={id}>
          {t("build.lowDisk", { name, gb: gigabytes(free) })}
        </ErrorLine>
      ))}
      {host && isWindows && (
        // A file of one host is not on another.
        <WindowsSource
          key={all ? ALL : host.id}
          host={all ? null : host.id}
          value={choice}
          onChange={setChoice}
        />
      )}
      {accepted && (
        <LicenseRows
          systems={[system]}
          accepted={accepted}
          checked={checked}
          onChange={setChecked}
        />
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!ready}>
          {t("build.start")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** What is asked before a system gets built. Null keeps it closed. */
export function BuildDialog({
  system,
  host,
  onClose,
}: {
  system: SystemOffer | null;
  /** The host to build on, when that is already clear. */
  host?: string;
  onClose: () => void;
}) {
  return (
    <Dialog open={system !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        {system && <BuildForm system={system} host={host} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}
