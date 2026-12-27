import { useTranslation } from "react-i18next";
import { useFileUrl } from "@/results/file-url";
import type { ShownFile } from "@/results/files";

/** What a closed machine shows in place of its screen. */
export function KeptPicture({
  name,
  files,
}: {
  name: string;
  files: ShownFile[];
}) {
  const { t } = useTranslation();
  const url = useFileUrl();
  const shot = files.findLast(({ kind }) => kind === "screenshot");
  const video = files.findLast(({ kind }) => kind === "recording");
  if (shot) {
    return (
      <img
        src={url(shot.id)}
        alt={t("closed.lastPicture", { name })}
        loading="lazy"
        className="h-full w-full object-contain"
      />
    );
  }
  if (video) {
    return (
      <video
        src={url(video.id)}
        preload="metadata"
        muted
        aria-hidden
        tabIndex={-1}
        className="pointer-events-none h-full w-full object-contain"
      />
    );
  }
  return <span className="p-3 text-fg-dim">{t("closed.noPicture")}</span>;
}
