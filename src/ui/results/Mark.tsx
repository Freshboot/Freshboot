import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/dialog";
import { ErrorLine, FormRow } from "@/components/form-row";
import { CheckIcon } from "@/components/icons";
import { Select } from "@/components/select";
import { StatusBadge, StatusDot } from "@/components/status";
import { Textarea } from "@/components/textarea";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { Verdict, type Mark } from "@/types/tests";
import { markTones } from "./mark-tones";

export function MarkBadge({ mark }: { mark: Mark | null }) {
  const { t } = useTranslation();
  const verdict = mark?.verdict ?? "unchecked";
  return (
    <StatusBadge tone={markTones[verdict]}>
      {t(`mark.verdict.${verdict}`)}
    </StatusBadge>
  );
}

function MarkForm({
  path,
  mark,
  onClose,
}: {
  path: string;
  mark: Mark | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [verdict, setVerdict] = useState<Verdict>(mark?.verdict ?? "unchecked");
  const [comment, setComment] = useState(mark?.comment ?? "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await send("PUT", path, { verdict, comment });
      onClose();
    } catch (problem) {
      setFailed(errorText(t, problem));
      setBusy(false);
    }
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={save}>
      <FormRow label={t("mark.title")}>
        <Select
          value={verdict}
          onValueChange={(next) => setVerdict(next as Verdict)}
          options={Verdict.options.map((value) => ({
            value,
            label: t(`mark.verdict.${value}`),
          }))}
        />
      </FormRow>
      <FormRow label={t("mark.comment")}>
        <Textarea
          rows={3}
          maxLength={2000}
          value={comment}
          onChange={(event) => setComment(event.target.value)}
        />
      </FormRow>
      {mark && (
        <p className="text-small text-fg-dim">
          {t("mark.by", {
            name: mark.by?.name ?? t("mark.gone"),
            time: formatDateTime(mark.at),
          })}
        </p>
      )}
      {failed && <ErrorLine>{failed}</ErrorLine>}
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary" busy={busy}>
          {t("common.save")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** What a person says about a test or a machine of it, and a way to say it. */
export function MarkButton({
  path,
  mark,
  name,
  canChange,
  compact = false,
}: {
  /** Where the mark is saved, like /tests/t_1/mark. */
  path: string;
  mark: Mark | null;
  /** What is marked. */
  name: string;
  canChange: boolean;
  /** Only the icon while nothing is marked, where there is no room. */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!canChange) return <MarkBadge mark={mark} />;
  const verdict = mark?.verdict ?? "unchecked";
  return (
    <>
      <Button
        size={compact && verdict === "unchecked" ? "icon" : "normal"}
        aria-label={
          verdict === "unchecked"
            ? t("mark.setFor", { name })
            : t("mark.change", {
                name,
                verdict: t(`mark.verdict.${verdict}`),
              })
        }
        onClick={() => setOpen(true)}
      >
        {verdict === "unchecked" ? (
          <>
            <CheckIcon />
            {!compact && t("mark.set")}
          </>
        ) : (
          <>
            <StatusDot tone={markTones[verdict]} />
            {t(`mark.verdict.${verdict}`)}
          </>
        )}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("mark.dialog", { name })}</DialogTitle>
            <DialogDescription>{t("mark.hint")}</DialogDescription>
          </DialogHeader>
          <MarkForm path={path} mark={mark} onClose={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
