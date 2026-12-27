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
import { ErrorLine, FormRow } from "@/components/form-row";
import { Select } from "@/components/select";
import { useLoad } from "@/data/use-load";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { User, UserThings } from "@/types/accounts";
import { pageOf } from "@/types/api";

const CHOICES = ["keep", "give", "delete"] as const;
type Choice = (typeof CHOICES)[number];

/** Asks what happens to the apps and tests of an account before it goes. */
export function RemovePersonDialog({
  user,
  onClose,
  onRemoved,
}: {
  user: User;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const { t } = useTranslation();
  const things = useLoad(`/users/${user.id}/things`, UserThings);
  const people = useLoad("/users?limit=200", pageOf(User));
  const [choice, setChoice] = useState<Choice>("keep");
  const [to, setTo] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { apps = 0, tests = 0 } = things.data ?? {};
  const heirs = (people.data?.items ?? []).filter(
    ({ id, role, disabled }) =>
      id !== user.id && role !== "viewer" && !disabled,
  );
  const remove = async () => {
    setBusy(true);
    setError(null);
    const query = new URLSearchParams({ things: choice });
    if (choice === "give" && to) query.set("to", to);
    try {
      await send("DELETE", `/users/${user.id}?${query}`);
      toast.success(t("people.deleted"));
      onRemoved();
    } catch (problem) {
      setError(errorText(t, problem));
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("people.deleteTitle", { name: user.username })}
          </DialogTitle>
          <DialogDescription>{t("people.deleteHint")}</DialogDescription>
        </DialogHeader>
        {things.error && <ErrorLine>{things.error}</ErrorLine>}
        {apps + tests > 0 && (
          <>
            <FormRow
              label={t("people.things")}
              hint={t(`people.thingsHint.${choice}`)}
            >
              <Select
                value={choice}
                onValueChange={(value) => setChoice(value as Choice)}
                options={CHOICES.map((value) => ({
                  value,
                  label: t(`people.thingsChoice.${value}`),
                }))}
              />
            </FormRow>
            <p className="text-fg-dim">
              {t("people.has", {
                apps: t("people.apps", { count: apps }),
                tests: t("people.tests", { count: tests }),
              })}
            </p>
            {choice === "give" && (
              <FormRow label={t("people.giveTo")}>
                <Select
                  value={to ?? ""}
                  onValueChange={setTo}
                  options={heirs.map(({ id, username }) => ({
                    value: id,
                    label: username,
                  }))}
                />
              </FormRow>
            )}
          </>
        )}
        {error && <ErrorLine>{error}</ErrorLine>}
        <DialogFooter>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            busy={busy}
            disabled={!things.data || (choice === "give" && !to)}
            onClick={() => void remove()}
          >
            {t("common.delete")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
