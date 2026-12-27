import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { z } from "zod";
import { Button } from "@/components/button";
import { ErrorLine } from "@/components/form-row";
import { UploadIcon } from "@/components/icons";
import { PasswordInput } from "@/components/password-input";
import { Select } from "@/components/select";
import { ProgressBar } from "@/components/spinner";
import { uploadIso } from "@/data/add-build";
import { useLoad } from "@/data/use-load";
import { errorText } from "@/lib/errors";
import { pickFiles } from "@/lib/pick-files";
import { HostFile } from "@/types/systems";
import { isProductKey, type SourceChoice } from "./windows-source";

const Files = z.object({ files: z.array(HostFile) });

const KINDS = ["publisher", "evaluation", "file"] as const;

/** A file that lies in the data folder of the host. */
function FolderFile({
  host,
  value,
  onChange,
}: {
  host: string;
  value: SourceChoice;
  onChange: (value: SourceChoice) => void;
}) {
  const { t } = useTranslation();
  const { data } = useLoad(`/hosts/${host}/iso-files`, Files, []);
  if (!data?.files.length) return null;
  return (
    <Select
      aria-label={t("source.folder")}
      placeholder={t("source.folder")}
      value={value.upload ? "" : value.name}
      onValueChange={(name) => onChange({ ...value, name, upload: null })}
      options={data.files.map(({ name }) => ({ value: name, label: name }))}
    />
  );
}

/** A file of the data folder of the host, or one that is sent now. */
function OwnFile({
  host,
  value,
  onChange,
}: {
  host: string | null;
  value: SourceChoice;
  onChange: (value: SourceChoice) => void;
}) {
  const { t } = useTranslation();
  const [percent, setPercent] = useState<number | null>(null);

  const send = async () => {
    const [file] = await pickFiles();
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".iso")) {
      return void toast.error(t("source.notIso"));
    }
    setPercent(0);
    try {
      const sent = await uploadIso(file, (part) =>
        setPercent(Math.floor(part * 100)),
      );
      onChange({ ...value, name: "", upload: sent });
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    setPercent(null);
  };

  return (
    <>
      {host !== null && (
        <FolderFile host={host} value={value} onChange={onChange} />
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          type="button"
          busy={percent !== null}
          onClick={() => void send()}
        >
          <UploadIcon />
          {t("source.upload")}
        </Button>
        {value.upload && <p className="break-all">{value.upload.name}</p>}
      </div>
      {percent !== null && (
        <ProgressBar value={percent} label={t("source.uploading")} />
      )}
    </>
  );
}

/** Where Windows comes from, for a new build of it on this host. */
export function WindowsSource({
  host,
  value,
  onChange,
}: {
  /** Null for several hosts, which have no folder in common. */
  host: string | null;
  value: SourceChoice;
  onChange: (value: SourceChoice) => void;
}) {
  const { t } = useTranslation();
  const keyId = useId();
  return (
    <div className="flex flex-col gap-2">
      <Select
        aria-label={t("source.title")}
        value={value.kind}
        onValueChange={(kind) =>
          onChange({ ...value, kind: KINDS.find((one) => one === kind)! })
        }
        options={KINDS.map((kind) => ({
          value: kind,
          label: t(`source.kind.${kind}`),
        }))}
      />
      <p className="text-small text-fg-dim">{t(`source.hint.${value.kind}`)}</p>
      {value.kind === "file" && (
        <OwnFile host={host} value={value} onChange={onChange} />
      )}
      {value.kind !== "evaluation" && (
        <div className="flex flex-col gap-1">
          <label htmlFor={keyId}>{t("source.key")}</label>
          <PasswordInput
            id={keyId}
            value={value.key}
            maxLength={29}
            placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
            onChange={(event) =>
              onChange({
                ...value,
                key: event.target.value.trim().toUpperCase(),
              })
            }
          />
          {!isProductKey(value.key) && (
            <ErrorLine>{t("source.badKey")}</ErrorLine>
          )}
        </div>
      )}
    </div>
  );
}
