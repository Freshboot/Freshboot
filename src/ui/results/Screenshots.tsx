import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, IconButton } from "@/components/button";
import { Card } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { DeviceCameraIcon, DownloadIcon, PencilIcon } from "@/components/icons";
import { SubPage } from "@/components/sub-page";
import { formatTime } from "@/lib/format";
import { machineNames } from "@/machines/names";
import { download } from "@/machines/use-machine-actions";
import { Waiting } from "@/pages/Waiting";
import type { Machine, Test } from "@/types/tests";
import { useFileUrl } from "./file-url";
import { momentName, type ShownFile } from "./files";
import { PictureEditor } from "./PictureEditor";
import { rowsOf } from "./rows";

/** One screenshot as large as the page allows. */
function Viewer({
  file,
  name,
  canEdit,
  onEdit,
  onClose,
}: {
  file: ShownFile;
  name: string;
  canEdit: boolean;
  onEdit: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const url = useFileUrl()(file.id);
  const said = [momentName(t, file), formatTime(file.at)];
  if (file.by) said.push(t("activity.by", { name: file.by.name }));
  return (
    <SubPage
      title={name}
      status={said.join(" | ")}
      onBack={onClose}
      actions={
        <>
          {canEdit && (
            <IconButton label={t("shots.edit")} onClick={onEdit}>
              <PencilIcon />
            </IconButton>
          )}
          <IconButton
            label={t("common.download")}
            onClick={() => download(url)}
          >
            <DownloadIcon />
          </IconButton>
        </>
      }
    >
      <img
        src={url}
        alt={t("shots.of", { name, moment: momentName(t, file) })}
        className="min-h-0 w-full flex-1 object-contain p-3"
      />
    </SubPage>
  );
}

type Shown = Pick<Machine, "id" | "system">;

/**
 * Screenshots in time order, the same moment of different machines side by
 * side.
 */
export function Screenshots({
  test,
  machines,
  files,
  canChange,
  downloadAll,
}: {
  test: Pick<Test, "id"> & { machines: Shown[] };
  /** Which machines to show, in this order. */
  machines: Shown[];
  files: ShownFile[] | null;
  canChange: boolean;
  /** Shows the button that downloads every screenshot of the test. */
  downloadAll?: boolean;
}) {
  const { t } = useTranslation();
  const fileUrl = useFileUrl();
  const [shown, setShown] = useState<ShownFile | null>(null);
  const [editing, setEditing] = useState<ShownFile | null>(null);
  if (!files) return <Waiting error={null} />;
  const names = machineNames(test.machines);
  const nameOf = (id: string) =>
    names[test.machines.findIndex((machine) => machine.id === id)] ?? id;
  const wanted = new Set(machines.map(({ id }) => id));
  const rows = rowsOf(
    t,
    files.filter((file) => wanted.has(file.machine)),
  );

  if (editing) {
    return (
      <PictureEditor
        file={editing}
        name={nameOf(editing.machine)}
        onClose={() => setEditing(null)}
      />
    );
  }
  if (shown) {
    return (
      <Viewer
        file={shown}
        name={nameOf(shown.machine)}
        canEdit={canChange}
        onEdit={() => {
          setEditing(shown);
          setShown(null);
        }}
        onClose={() => setShown(null)}
      />
    );
  }
  if (!rows.length) {
    return (
      <EmptyState
        icon={DeviceCameraIcon}
        title={t("shots.none")}
        hint={t("shots.noneHint")}
      />
    );
  }
  return (
    <div
      data-slot="screenshots"
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3"
    >
      {downloadAll && (
        <Button
          className="self-start"
          onClick={() =>
            download(`/api/v1/tests/${test.id}/download?only=screenshots`)
          }
        >
          <DownloadIcon />
          {t("shots.downloadAll")}
        </Button>
      )}
      {rows.map((row) => (
        <section key={row.key} className="flex flex-col gap-2">
          <h2 className="text-normal font-strong">{row.label}</h2>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {machines.flatMap((machine) =>
              (row.pictures.get(machine.id) ?? []).map((file) => (
                <li key={file.id} className="min-w-0">
                  <Card
                    title={nameOf(machine.id)}
                    flush
                    scroll={false}
                    footer={[
                      formatTime(file.at),
                      ...(file.copyOf ? [t("shots.edited")] : []),
                    ].join(" | ")}
                  >
                    <button
                      type="button"
                      className="flex aspect-video w-full items-center justify-center overflow-hidden"
                      onClick={() => setShown(file)}
                    >
                      <img
                        src={fileUrl(file.id)}
                        alt={t("shots.of", {
                          name: nameOf(machine.id),
                          moment: momentName(t, file),
                        })}
                        loading="lazy"
                        className="h-full w-full object-contain"
                      />
                    </button>
                  </Card>
                </li>
              )),
            )}
          </ul>
        </section>
      ))}
    </div>
  );
}
