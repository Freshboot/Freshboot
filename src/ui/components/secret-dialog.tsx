import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { CopyLine } from "@/components/copy-line";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/dialog";

/** A link or a key that is shown this once. */
export function SecretDialog({
  title,
  hint,
  value,
  onClose,
}: {
  title: string;
  hint: string;
  /** Null keeps it closed. */
  value: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={value !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{hint}</DialogDescription>
        </DialogHeader>
        {value !== null && <CopyLine value={value} wrap />}
        <DialogFooter>
          <Button onClick={onClose}>{t("common.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
