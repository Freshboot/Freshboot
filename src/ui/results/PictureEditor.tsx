import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/button";
import { UndoIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { SubPage } from "@/components/sub-page";
import { ViewTabs } from "@/components/view-tabs";
import { ask } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { artifactUrl } from "@/machines/use-machine-actions";
import type { ShownFile } from "./files";
import { KeptFile } from "@/types/tests";
import { drawShape, type Point, type Shape, type Tool } from "./shapes";

const TOOLS: Tool[] = ["box", "arrow", "text", "blur"];

/** Draws on a copy of a screenshot. The screenshot itself stays as it is. */
export function PictureEditor({
  file,
  name,
  onClose,
}: {
  file: ShownFile;
  name: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [picture, setPicture] = useState<HTMLImageElement | null>(null);
  const [tool, setTool] = useState<Tool>("box");
  const [text, setText] = useState("");
  const [shapes, setShapes] = useState<Shape[]>([]);
  // The first corner, and where the second would be right now.
  const [start, setStart] = useState<Point | null>(null);
  const [at, setAt] = useState<Point | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const image = new Image();
    image.onload = () => setPicture(image);
    image.onerror = () => toast.error(t("shots.editFailed"));
    image.src = artifactUrl(file.id);
  }, [file.id, t]);

  const draw = useCallback(
    (draft: Shape | null, cursor: Point | null) => {
      const element = canvas.current;
      const context = element?.getContext("2d");
      if (!element || !context || !picture) return;
      context.drawImage(picture, 0, 0);
      const color = getComputedStyle(element).color;
      for (const shape of draft ? [...shapes, draft] : shapes) {
        drawShape(context, shape, color);
      }
      if (cursor) {
        context.fillStyle = color;
        context.fillRect(cursor.x - 8, cursor.y - 1, 16, 2);
        context.fillRect(cursor.x - 1, cursor.y - 8, 2, 16);
      }
    },
    [picture, shapes],
  );

  const draft =
    start && at ? { tool, from: start, to: at, text: text.trim() } : null;
  useEffect(() => {
    draw(draft, at);
  });

  /** Where the pointer is in pixels of the picture. */
  const placeOf = (event: React.PointerEvent): Point => {
    const element = canvas.current!;
    const box = element.getBoundingClientRect();
    return {
      x: Math.round(((event.clientX - box.left) / box.width) * element.width),
      y: Math.round(((event.clientY - box.top) / box.height) * element.height),
    };
  };
  const add = (from: Point, to: Point) => {
    if (tool === "text" && !text.trim()) {
      toast.error(t("shots.typeFirst"));
      return;
    }
    const tiny = Math.abs(to.x - from.x) < 4 && Math.abs(to.y - from.y) < 4;
    if (tool !== "text" && tiny) return;
    setShapes((all) => [...all, { tool, from, to, text: text.trim() }]);
    setStart(null);
  };
  // Text takes one point, the others two: drag, or click and click again.
  const press = (point: Point) => {
    if (tool === "text") add(point, point);
    else if (start) add(start, point);
    else setStart(point);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    const element = canvas.current!;
    const cursor = at ?? { x: element.width / 2, y: element.height / 2 };
    const step = event.shiftKey ? 1 : Math.max(2, element.width / 50);
    const move = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    }[event.key];
    if (move) {
      event.preventDefault();
      setAt({
        x: Math.round(
          Math.min(element.width, Math.max(0, cursor.x + move[0]!)),
        ),
        y: Math.round(
          Math.min(element.height, Math.max(0, cursor.y + move[1]!)),
        ),
      });
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      press(cursor);
      setAt(cursor);
    } else if (event.key === "Escape" && start) {
      event.preventDefault();
      event.stopPropagation();
      setStart(null);
    }
  };

  const save = async () => {
    setBusy(true);
    draw(null, null);
    try {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.current!.toBlob(resolve, "image/png"),
      );
      if (!blob) throw new Error(t("shots.editFailed"));
      await ask(
        "POST",
        `/artifacts/${file.id}/copies`,
        blob,
        KeptFile,
        "image/png",
      );
      toast.success(t("shots.saved"));
      onClose();
    } catch (problem) {
      toast.error(errorText(t, problem));
      setBusy(false);
    }
  };

  return (
    <SubPage
      title={t("shots.editTitle", { name })}
      onBack={onClose}
      toolbar={
        <div className="flex w-full flex-wrap items-center gap-2">
          <ViewTabs
            label={t("shots.tool")}
            tabs={TOOLS.map((id) => ({ id, label: t(`shots.tools.${id}`) }))}
            value={tool}
            onChange={(next) => {
              setTool(next);
              setStart(null);
            }}
          />
          {tool === "text" && (
            <Input
              className="w-list"
              aria-label={t("shots.text")}
              placeholder={t("shots.text")}
              maxLength={200}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          )}
          <IconButton
            label={t("shots.undo")}
            disabled={!shapes.length && !start}
            onClick={() => {
              if (start) setStart(null);
              else setShapes((all) => all.slice(0, -1));
            }}
          >
            <UndoIcon />
          </IconButton>
          <span className="ms-auto flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              busy={busy}
              disabled={!shapes.length}
              onClick={() => void save()}
            >
              {t("shots.save")}
            </Button>
          </span>
        </div>
      }
    >
      <div className="flex min-h-0 flex-col items-center gap-2 p-3">
        <p className="text-small text-fg-dim">{t("shots.editHint")}</p>
        <canvas
          ref={canvas}
          width={picture?.naturalWidth ?? 0}
          height={picture?.naturalHeight ?? 0}
          tabIndex={0}
          role="application"
          aria-label={t("shots.canvas", { name })}
          className="max-w-full cursor-crosshair touch-none text-error"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            const point = placeOf(event);
            setAt(point);
            press(point);
          }}
          onPointerMove={(event) => {
            if (start) setAt(placeOf(event));
          }}
          onPointerUp={(event) => {
            const point = placeOf(event);
            // Drawn by dragging. A click leaves the first corner for a second.
            if (
              start &&
              Math.hypot(point.x - start.x, point.y - start.y) > 12
            ) {
              add(start, point);
              setAt(null);
            }
          }}
          onKeyDown={onKeyDown}
        />
      </div>
    </SubPage>
  );
}
