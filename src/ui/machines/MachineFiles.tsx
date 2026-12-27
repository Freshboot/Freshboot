import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, IconButton } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine } from "@/components/form-row";
import {
  ArrowLeftIcon,
  DownloadIcon,
  FileDirectoryIcon,
  FileIcon,
  SyncIcon,
  UploadIcon,
} from "@/components/icons";
import { List, ListRow, ListRowAction } from "@/components/list";
import { Pane } from "@/components/pane";
import { useLoad } from "@/data/use-load";
import { formatSize } from "@/lib/format";
import { pickFiles } from "@/lib/pick-files";
import { Waiting } from "@/pages/Waiting";
import { hostMethods } from "@/types/host-protocol";
import type { Machine } from "@/types/tests";
import { childOf, parentOf } from "./guest-path";
import { download } from "./use-machine-actions";

/** Where files that are sent arrive, on every system we build. */
const START: Record<Machine["system"]["family"], string> = {
  windows: "C:\\Users\\User\\Downloads",
  linux: "/home/user/Downloads",
  android: "/sdcard/Download",
};

const FileList = hostMethods["machine.list_files"].result;

/** Looks into the folders of a machine, sends files and gets them. */
export function MachineFiles({
  machine,
  onFiles,
}: {
  machine: Machine;
  onFiles: (files: File[]) => void;
}) {
  const { t } = useTranslation();
  const [path, setPath] = useState(START[machine.system.family]);
  const base = `/machines/${machine.id}/files`;
  const { data, error, reload } = useLoad(
    `${base}?path=${encodeURIComponent(path)}`,
    FileList,
    ["operation.changed"],
  );
  const up = parentOf(path);
  const files = data?.files.toSorted(
    (a, b) =>
      Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name),
  );
  return (
    <>
      <div className="flex items-center gap-2 p-3">
        <Button onClick={() => void pickFiles().then(onFiles)}>
          <UploadIcon />
          {t("files.send")}
        </Button>
        <span className="ms-auto flex">
          <IconButton
            label={t("files.up")}
            disabled={up === null}
            onClick={() => up !== null && setPath(up)}
          >
            <ArrowLeftIcon />
          </IconButton>
          <IconButton label={t("files.refresh")} onClick={reload}>
            <SyncIcon />
          </IconButton>
        </span>
      </div>
      <p
        dir="ltr"
        title={path}
        className="truncate px-3 pb-2 font-mono text-small text-fg-dim"
      >
        {path}
      </p>
      <Pane edge="top">
        {error ? (
          <ErrorLine className="p-3">{error}</ErrorLine>
        ) : !files ? (
          <Waiting error={null} />
        ) : (
          <List
            endLine
            fill
            label={t("files.folder", { path })}
            empty={<EmptyState title={t("files.empty")} />}
          >
            {files.map((file) =>
              file.folder ? (
                <ListRow
                  key={file.name}
                  icon={<FileDirectoryIcon />}
                  title={file.name}
                  onSelect={() => setPath(childOf(path, file.name))}
                />
              ) : (
                <ListRow
                  key={file.name}
                  icon={<FileIcon />}
                  title={file.name}
                  end={
                    <span className="text-small text-fg-dim">
                      {formatSize(file.size)}
                    </span>
                  }
                  actions={
                    <ListRowAction
                      label={t("files.get", { name: file.name })}
                      onClick={() =>
                        download(
                          `/api/v1${base}/content?path=${encodeURIComponent(childOf(path, file.name))}`,
                        )
                      }
                    >
                      <DownloadIcon />
                    </ListRowAction>
                  }
                />
              ),
            )}
          </List>
        )}
        {data?.more && (
          <p className="p-3 text-small text-fg-dim">{t("files.more")}</p>
        )}
      </Pane>
    </>
  );
}
