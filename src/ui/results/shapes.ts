/** What can be drawn onto a screenshot, in pixels of the picture. */

export type Tool = "box" | "arrow" | "text" | "blur";

export interface Point {
  x: number;
  y: number;
}

export interface Shape {
  tool: Tool;
  from: Point;
  to: Point;
  text: string;
}

/** The area two corners span, whichever way round they are. */
const areaOf = ({ from, to }: Pick<Shape, "from" | "to">) => ({
  x: Math.min(from.x, to.x),
  y: Math.min(from.y, to.y),
  width: Math.abs(to.x - from.x),
  height: Math.abs(to.y - from.y),
});

/** The side of one square of a blurred area. Smaller could still be read. */
const BLOCK = 24;

/** Replaces the area with a few large squares, so nothing can be read. */
function blur(context: CanvasRenderingContext2D, shape: Shape) {
  const { x, y, width, height } = areaOf(shape);
  if (width < 1 || height < 1) return;
  const small = document.createElement("canvas");
  small.width = Math.max(1, Math.round(width / BLOCK));
  small.height = Math.max(1, Math.round(height / BLOCK));
  const inner = small.getContext("2d");
  if (!inner) return;
  inner.imageSmoothingQuality = "high";
  inner.drawImage(
    context.canvas,
    x,
    y,
    width,
    height,
    0,
    0,
    small.width,
    small.height,
  );
  context.save();
  context.imageSmoothingEnabled = false;
  context.drawImage(small, x, y, width, height);
  context.restore();
}

function arrow(context: CanvasRenderingContext2D, { from, to }: Shape) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const head = context.lineWidth * 4;
  context.beginPath();
  context.moveTo(from.x, from.y);
  context.lineTo(to.x, to.y);
  for (const side of [-1, 1]) {
    context.moveTo(to.x, to.y);
    context.lineTo(
      to.x - head * Math.cos(angle + (side * Math.PI) / 6),
      to.y - head * Math.sin(angle + (side * Math.PI) / 6),
    );
  }
  context.stroke();
}

export function drawShape(
  context: CanvasRenderingContext2D,
  shape: Shape,
  color: string,
) {
  if (shape.tool === "blur") return blur(context, shape);
  const size = Math.max(3, Math.round(context.canvas.width / 320));
  context.save();
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = size;
  context.lineCap = "round";
  context.lineJoin = "round";
  if (shape.tool === "box") {
    const { x, y, width, height } = areaOf(shape);
    context.strokeRect(x, y, width, height);
  } else if (shape.tool === "arrow") {
    arrow(context, shape);
  } else {
    context.font = `600 ${size * 7}px sans-serif`;
    context.textBaseline = "middle";
    // A dark edge keeps the words readable on any picture.
    context.strokeStyle = "black";
    context.strokeText(shape.text, shape.from.x, shape.from.y);
    context.fillText(shape.text, shape.from.x, shape.from.y);
  }
  context.restore();
}
