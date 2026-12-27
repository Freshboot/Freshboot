import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/empty-state";
import { AlertIcon } from "@/components/icons";

/** While something loads, or when it could not. */
export function Waiting({ error }: { error: string | null }) {
  const { t } = useTranslation();
  if (error) {
    return (
      <div role="alert">
        <EmptyState
          icon={AlertIcon}
          title={t("frame.loadFailed", { message: error })}
        />
      </div>
    );
  }
  return (
    <p role="status" className="p-3 text-fg-dim">
      {t("common.loading")}
    </p>
  );
}
