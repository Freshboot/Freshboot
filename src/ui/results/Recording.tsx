import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { DownloadIcon } from "@/components/icons";
import { Select } from "@/components/select";
import { formatDuration, formatTime } from "@/lib/format";
import { errorText } from "@/lib/errors";
import { download } from "@/machines/use-machine-actions";
import { Waiting } from "@/pages/Waiting";
import { ApiError } from "@/types/api";
import type { Machine, TimelineEntry } from "@/types/tests";
import { useFileUrl } from "./file-url";
import type { ShownFile } from "./files";
import { picked, pick } from "./moment";

const SPEEDS = ["0.5", "1", "1.5", "2", "4", "8"];

/** The states worth jumping to in a video. */
const MARKERS = [
  "installing",
  "opening",
  "opened",
  "no_window",
  "unverified",
  "failed",
  "closing",
] as const;

/** Where a time of the timeline is in a recording, in seconds. */
const secondsInto = (recording: ShownFile, at: string) =>
  Math.max(0, (Date.parse(at) - Date.parse(recording.at)) / 1000);

type Recorded = Pick<Machine, "id" | "system">;

interface Marker {
  at: string;
  label: string;
  place: number;
}

function markersOf(
  t: TFunction,
  recording: ShownFile,
  entries: TimelineEntry[],
  run: number,
): Marker[] {
  return entries.flatMap((entry) => {
    if (entry.run !== run || !entry.state) return [];
    const state = MARKERS.find((one) => one === entry.state!.state);
    if (!state || entry.at < recording.at) return [];
    const label =
      entry.state.state === "failed"
        ? t(`machine.failed.${entry.state.step}`)
        : t(`machine.state.${state === "failed" ? "closed" : state}`);
    return [{ at: entry.at, label, place: secondsInto(recording, entry.at) }];
  });
}

const length = (seconds: number) => formatDuration(seconds * 1000);

/** Cuts a part out of a recording and downloads it. */
function Clip({
  recording,
  video,
}: {
  recording: ShownFile;
  video: React.RefObject<HTMLVideoElement | null>;
}) {
  const { t } = useTranslation();
  const url = useFileUrl()(recording.id);
  const [from, setFrom] = useState<number | null>(null);
  const [to, setTo] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const now = () => Math.round((video.current?.currentTime ?? 0) * 10) / 10;
  const ready = from !== null && to !== null && to > from;
  const cut = async () => {
    setBusy(true);
    try {
      const response = await fetch(`${url}/clip?from=${from}&to=${to}`);
      if (!response.ok) {
        const said = ApiError.safeParse(
          await response.json().catch(() => null),
        );
        throw new Error(said.data?.error.message ?? response.statusText);
      }
      const blob = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = blob;
      link.download = "clip.mp4";
      link.click();
      URL.revokeObjectURL(blob);
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    setBusy(false);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button onClick={() => setFrom(now())}>{t("video.clipStart")}</Button>
      <Button onClick={() => setTo(now())}>{t("video.clipEnd")}</Button>
      <Button disabled={!ready} busy={busy} onClick={() => void cut()}>
        <DownloadIcon />
        {t("video.clip")}
      </Button>
      {(from !== null || to !== null) && (
        <span role="status" className="text-small tabular-nums text-fg-dim">
          {[
            t("video.from", { time: from === null ? "?" : length(from) }),
            t("video.to", { time: to === null ? "?" : length(to) }),
          ].join(" | ")}
        </span>
      )}
    </div>
  );
}

function Video({
  machine,
  recording,
  entries,
  canCut,
}: {
  machine: Recorded;
  recording: ShownFile;
  entries: TimelineEntry[];
  canCut: boolean;
}) {
  const { t } = useTranslation();
  const url = useFileUrl()(recording.id);
  const video = useRef<HTMLVideoElement>(null);
  const [speed, setSpeed] = useState("1");
  const markers = markersOf(t, recording, entries, recording.run);
  const seek = (seconds: number) => {
    const element = video.current;
    if (!element) return;
    const end = element.duration;
    element.currentTime = Number.isFinite(end)
      ? Math.min(seconds, end)
      : seconds;
  };

  useEffect(() => {
    if (video.current) video.current.playbackRate = Number(speed);
  }, [speed]);

  // Also right after it shows, when the time was picked from another view.
  const { machine: of, at, turn } = picked.use((state) => state);
  const jumped = useRef(0);
  useEffect(() => {
    if (!at || of !== machine.id || turn === jumped.current) return;
    jumped.current = turn;
    seek(secondsInto(recording, at));
  }, [of, at, turn, recording, machine.id]);

  const stillComing =
    recording.state === "recording" || recording.state === "arriving";
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {recording.state === "incomplete" && (
        <p role="status" className="shrink-0 text-warn">
          {t("video.incomplete")}
        </p>
      )}
      {stillComing && (
        <p role="status" className="shrink-0 text-fg-dim">
          {t(`video.${recording.state as "recording" | "arriving"}`)}
        </p>
      )}
      <video
        ref={video}
        controls
        muted
        playsInline
        preload="metadata"
        aria-label={t("video.label", { name: machine.system.name })}
        src={url}
        className="min-h-list w-full min-w-0 flex-1 object-contain"
        onLoadedMetadata={(event) => {
          event.currentTarget.playbackRate = Number(speed);
        }}
      />
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Select
          className="w-auto"
          aria-label={t("video.speed")}
          value={speed}
          onValueChange={setSpeed}
          options={SPEEDS.map((value) => ({ value, label: `${value}x` }))}
        />
        {canCut && <Clip recording={recording} video={video} />}
        <IconButton
          className="ms-auto"
          label={t("video.download")}
          disabled={stillComing}
          onClick={() => download(url)}
        >
          <DownloadIcon />
        </IconButton>
      </div>
      {markers.length > 0 && (
        <div
          role="group"
          aria-label={t("video.markers")}
          className="flex max-h-form-label shrink-0 flex-wrap gap-2 overflow-y-auto"
        >
          {markers.map((marker) => (
            <Button
              key={marker.at + marker.label}
              onClick={() => pick(machine.id, marker.at)}
            >
              {marker.label}
              <span className="tabular-nums text-fg-dim">
                {length(marker.place)}
              </span>
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The recordings of one machine, the newest shown first. */
export function Recording({
  machine,
  recordings,
  entries = [],
  canCut = true,
}: {
  machine: Recorded;
  recordings: ShownFile[] | null;
  /** What happened, for the places to jump to. */
  entries?: TimelineEntry[];
  /** Offers to download a part of it. */
  canCut?: boolean;
}) {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState<string | null>(null);
  if (!recordings) return <Waiting error={null} />;
  const recording =
    recordings.find((file) => file.id === chosen) ?? recordings.at(-1);
  if (!recording) {
    return <EmptyState title={t("video.none")} hint={t("video.noneHint")} />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      {recordings.length > 1 && (
        <Select
          className="w-auto shrink-0 self-start"
          aria-label={t("video.which")}
          value={recording.id}
          onValueChange={setChosen}
          options={recordings.map((file) => ({
            value: file.id,
            label: t("video.at", { time: formatTime(file.at) }),
          }))}
        />
      )}
      <Video
        key={recording.id}
        machine={machine}
        recording={recording}
        entries={entries}
        canCut={canCut}
      />
    </div>
  );
}
