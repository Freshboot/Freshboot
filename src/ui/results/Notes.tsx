import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ErrorLine } from "@/components/form-row";
import { Textarea } from "@/components/textarea";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { useTimeline } from "@/machines/use-timeline";
import { Waiting } from "@/pages/Waiting";
import type { Machine } from "@/types/tests";

/** What people wrote about a machine. */
export function Notes({
  machine,
  canChange,
}: {
  machine: Machine;
  canChange: boolean;
}) {
  const { t } = useTranslation();
  const { entries, error } = useTimeline(machine.test, machine.id);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const notes = entries?.filter((entry) => entry.what === "note");

  const add = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      await send("POST", `/machines/${machine.id}/notes`, {
        text: text.trim(),
      });
      setText("");
    } catch (problem) {
      setFailed(errorText(t, problem));
    }
    setBusy(false);
  };

  return (
    <div className="flex flex-col gap-3 p-3">
      {canChange && (
        <form className="flex flex-col gap-2" onSubmit={add}>
          <Textarea
            rows={3}
            maxLength={2000}
            aria-label={t("notes.new")}
            placeholder={t("notes.new")}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <Button
            type="submit"
            className="self-end"
            busy={busy}
            disabled={!text.trim()}
          >
            {t("notes.add")}
          </Button>
        </form>
      )}
      {failed && <ErrorLine>{failed}</ErrorLine>}
      {error && <ErrorLine>{error}</ErrorLine>}
      {!notes ? (
        !error && <Waiting error={null} />
      ) : !notes.length ? (
        <p className="text-fg-dim">{t("notes.none")}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {notes.map((note) => (
            <li key={note.id} className="flex flex-col">
              <p className="whitespace-pre-wrap break-words">{note.message}</p>
              <p className="text-small text-fg-dim">
                {[
                  ...(note.by
                    ? [t("activity.by", { name: note.by.name })]
                    : []),
                  formatDateTime(note.at),
                ].join(" | ")}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
