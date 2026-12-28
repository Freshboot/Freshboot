import { useTranslation } from "react-i18next";
import { z } from "zod";
import { AuthFrame } from "@/auth/AuthFrame";
import { buttonVariants } from "@/components/button-variants";
import { CopyLine } from "@/components/copy-line";
import { ErrorLine } from "@/components/form-row";
import { DownloadIcon } from "@/components/icons";
import { SectionCard } from "@/components/section-card";
import { useLoad } from "@/data/use-load";
import { formatSize } from "@/lib/format";
import { pageOf } from "@/types/api";
import { Download } from "@/types/server-info";

const Downloads: z.ZodType<{ items: Download[] }> = pageOf(Download);
const SYSTEMS = ["linux", "darwin", "windows"] as const;

/** The command line tool, for the version of this server. */
export function DownloadsPage() {
  const { t } = useTranslation();
  const { data, error } = useLoad("/downloads", Downloads);
  return (
    <AuthFrame title={t("downloads.title")} hint={t("downloads.hint")}>
      {error && <ErrorLine>{error}</ErrorLine>}
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data?.items.length === 0 && <p>{t("downloads.none")}</p>}
      {SYSTEMS.map((os) => {
        const files = data?.items.filter((file) => file.os === os) ?? [];
        return (
          files.length > 0 && (
            <SectionCard
              key={os}
              title={t(`downloads.os.${os}`)}
              help={{ core: "commandLine" }}
            >
              {files.map((file) => (
                <div key={file.id} className="flex items-center gap-3">
                  <span className="min-w-0 flex-1">
                    {t(`downloads.arch.${os}.${file.arch}`)}
                    <span className="block text-small text-fg-dim">
                      {formatSize(file.size)}
                    </span>
                  </span>
                  <a
                    href={`/downloads/${file.id}`}
                    download
                    aria-label={t("downloads.get", {
                      system: t(`downloads.os.${os}`),
                      processor: t(`downloads.arch.${os}.${file.arch}`),
                    })}
                    className={buttonVariants()}
                  >
                    <DownloadIcon />
                    {t("downloads.download")}
                  </a>
                </div>
              ))}
            </SectionCard>
          )
        );
      })}
      <div className="flex flex-col gap-1">
        <p className="text-fg-dim">{t("downloads.then")}</p>
        <CopyLine value={`freshboot login ${window.location.origin}`} wrap />
      </div>
    </AuthFrame>
  );
}
