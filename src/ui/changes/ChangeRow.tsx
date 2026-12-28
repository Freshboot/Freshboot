import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { formatSize } from "@/lib/format";
import type { ComparedEntry } from "@/types/changes";
import { firewallText, pathChange } from "./words";

/** One thing that is different from a clean system. */
export function ChangeRow({
  entry,
  name = entry.name,
}: {
  entry: ComparedEntry;
  /** Shorter, when a folder above says the rest. */
  name?: string;
}) {
  const { t } = useTranslation();
  const { title, value, was, size, wasSize, marks = [], other } = entry;
  const isPath = marks.includes("path");
  const path = isPath ? pathChange(entry) : null;
  const shown = (text: string) =>
    entry.section === "firewall" ? firewallText(text) : text;
  const facts = [
    size !== undefined &&
      (wasSize !== undefined && wasSize !== size
        ? t("changes.sizeWas", {
            size: formatSize(size),
            was: formatSize(wasSize),
          })
        : formatSize(size)),
    entry.start && t("changes.starts", { when: entry.start }),
    entry.account && t("changes.runsAs", { account: entry.account }),
    entry.by && t("changes.by", { name: entry.by }),
    ...marks.map((mark) => t(`changes.mark.${mark}`)),
    entry.hidden && t(`changes.reason.${entry.hidden}`),
  ].filter(Boolean);
  const lines = path
    ? [
        ...path.added.map((folder) => t("changes.pathAdds", { folder })),
        ...path.removed.map((folder) => t("changes.pathRemoves", { folder })),
      ]
    : [
        value && shown(value),
        was !== undefined &&
          was !== value &&
          t("changes.was", { value: shown(was) }),
        entry.permissions?.length &&
          t("changes.asksFor", {
            // Android's own ones are known by the last part of their name.
            list: entry.permissions
              .map((name) => name.replace(/^android\.permission\./, ""))
              .join(", "),
          }),
      ];
  const older =
    other &&
    [
      other.value !== value && other.value,
      other.size !== undefined && other.size !== size && formatSize(other.size),
      other.start !== entry.start && other.start,
      other.account !== entry.account && other.account,
    ].filter(Boolean);
  return (
    <div
      className="flex min-w-0 flex-1 flex-col py-1"
      data-slot="change"
      data-change={entry.change}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate" title={entry.name}>
          {title ?? name}
        </span>
        {entry.change !== "added" && (
          <Badge>{t(`changes.kind.${entry.change}`)}</Badge>
        )}
      </div>
      {title && title !== name && (
        <p className="break-all text-small text-fg-dim">{name}</p>
      )}
      {lines.map(
        (line, index) =>
          line && (
            <p
              key={index}
              className="line-clamp-3 break-all text-small text-fg-dim"
              title={line}
            >
              {line}
            </p>
          ),
      )}
      {facts.length > 0 && (
        <p className="break-words text-small text-fg-dim">
          {facts.join(" | ")}
        </p>
      )}
      {!!older?.length && (
        <p className="break-all text-small text-fg-dim">
          {t("changes.inOther", { value: older.join(" | ") })}
        </p>
      )}
    </div>
  );
}
