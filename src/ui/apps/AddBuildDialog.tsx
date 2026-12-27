import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/button";
import { Checkbox } from "@/components/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/dialog";
import { DropZone } from "@/components/drop-zone";
import { ErrorLine, FormRow } from "@/components/form-row";
import { UploadIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { JobProgress } from "@/components/job-progress";
import { addBuild } from "@/data/add-build";
import { errorText } from "@/lib/errors";
import { formatSize } from "@/lib/format";
import { navigate } from "@/lib/router";

function Check({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <label className="flex min-h-control cursor-pointer items-center gap-2 pointer-coarse:min-h-touch">
      <Checkbox
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
      />
      {label}
    </label>
  );
}

function AddForm({
  app,
  files: first,
  onClose,
}: {
  app?: { id: string; name: string };
  files: File[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [files, setFiles] = useState(first);
  const [link, setLink] = useState("");
  const [web, setWeb] = useState(false);
  const [isPrivate, setPrivate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [percent, setPercent] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => void (shown.current = false);
  }, []);

  const take = (more: File[]) => {
    setFiles(more);
    setLink("");
    setFailed(null);
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    const uploading = files.length > 0;
    try {
      const build = await addBuild(
        uploading ? files : link,
        uploading
          ? (fraction) => setPercent(Math.floor(fraction * 100))
          : undefined,
        {
          app: app?.id,
          private: app ? undefined : isPrivate,
          as: !uploading && web ? "web" : undefined,
        },
      );
      toast.success(t("apps.add.done", { name: build.app.name }));
      // Somebody who closed it went on to other things.
      if (shown.current) {
        onClose();
        navigate(`/apps/${build.app.id}`);
      }
    } catch (problem) {
      const why = errorText(t, problem);
      if (shown.current) {
        setFailed(why);
        setBusy(false);
        setPercent(null);
      } else toast.error(why);
    }
  };

  return (
    <form className="flex min-w-0 flex-col gap-3" onSubmit={add}>
      <DropZone
        boxed
        onFiles={busy ? undefined : take}
        className="flex flex-col items-center gap-2 p-4 text-center"
      >
        {files.length ? (
          <ul className="flex max-w-full flex-col gap-1">
            {files.map((file) => (
              <li key={file.name} className="truncate" dir="ltr">
                {file.name}{" "}
                <span className="text-fg-dim">{formatSize(file.size)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p>{t("apps.add.drop")}</p>
        )}
        <Button onClick={() => picker.current?.click()} disabled={busy}>
          <UploadIcon />
          {t("apps.add.choose")}
        </Button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label={t("apps.add.choose")}
          onChange={(event) => {
            const picked = [...(event.target.files ?? [])];
            if (picked.length) take(picked);
            event.target.value = "";
          }}
        />
      </DropZone>
      <FormRow label={t("apps.add.link")} hint={t("apps.add.linkHint")}>
        <Input
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
          maxLength={2048}
          disabled={busy}
          value={link}
          placeholder="https://github.com/owner/repo"
          onChange={(event) => {
            setLink(event.target.value);
            setFiles([]);
            setFailed(null);
          }}
        />
      </FormRow>
      {link.trim() !== "" && (
        <Check checked={web} onChange={setWeb} label={t("apps.add.asWeb")} />
      )}
      {!app && (
        <Check
          checked={isPrivate}
          onChange={setPrivate}
          label={t("apps.private")}
        />
      )}
      {percent !== null && (
        <JobProgress percent={percent} label={t("apps.add.uploading")} />
      )}
      {busy && (
        <p role="status" className="text-fg-dim">
          {percent === null || percent === 100
            ? t("apps.add.reading")
            : t("apps.add.uploading")}
        </p>
      )}
      {failed && <ErrorLine>{failed}</ErrorLine>}
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          {busy ? t("common.close") : t("common.cancel")}
        </Button>
        <Button
          type="submit"
          variant="primary"
          busy={busy}
          disabled={!files.length && !link.trim()}
        >
          {t("common.add")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Adds a build from files or a link. `files` is null while closed, and holds
 * what was dropped on the page when it opens.
 */
export function AddBuildDialog({
  app,
  files,
  onClose,
}: {
  app?: { id: string; name: string };
  files: File[] | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={files !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {app
              ? t("apps.add.buildTitle", { name: app.name })
              : t("apps.add.title")}
          </DialogTitle>
          <DialogDescription>{t("apps.add.hint")}</DialogDescription>
        </DialogHeader>
        {files && <AddForm app={app} files={files} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}
