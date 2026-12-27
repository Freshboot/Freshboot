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
import { DocsLink } from "@/components/docs-link";
import { gigabytes } from "@/lib/systems";
import type { SystemOffer } from "@/types/tests";

/** The sizes a machine of a system can have. */
export function SizesDialog({
  system,
  onClose,
}: {
  system: SystemOffer | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={system !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        {system && (
          <>
            <DialogHeader>
              <DialogTitle>
                {t("systems.sizes.title", { name: system.name })}
              </DialogTitle>
              <DialogDescription>{t("systems.sizes.hint")}</DialogDescription>
            </DialogHeader>
            <ul className="flex flex-col gap-1">
              {system.sizes.map(({ cpus, memoryMb }, at) => (
                <li key={at}>
                  {[
                    t("systems.sizes.size", {
                      count: cpus,
                      gb: gigabytes(memoryMb),
                    }),
                    ...(at === 0 ? [t("systems.sizes.default")] : []),
                  ].join(" | ")}
                </li>
              ))}
            </ul>
            <DialogFooter>
              <DocsLink core="sizes">{t("systems.sizes.docs")}</DocsLink>
              <Button onClick={onClose}>{t("common.close")}</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
