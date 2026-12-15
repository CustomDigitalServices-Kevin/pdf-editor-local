// Pure geometry helpers for moving/resizing annotations in VIEW POINTS.

import type { Annotation, Rect } from "../core/types";
import type { PDFFont } from "@cantoo/pdf-lib";
import { layoutText } from "../core/text-layout";

/** Bounding rect for the rectangle-shaped annotations, else null. */
export function annotationRect(a: Annotation): Rect | null {
  switch (a.type) {
    case "text":
    case "rect":
    case "ellipse":
    case "highlight":
    case "underline":
    case "strike":
    case "whiteout":
    case "image":
    case "signature":
    case "link":
      return { x: a.x, y: a.y, w: a.w, h: a.h };
    default:
      return null;
  }
}

export function arrowDelta(key: string, step: number) {
  switch (key) {
    case "ArrowLeft":
      return { dx: -step, dy: 0 };
    case "ArrowRight":
      return { dx: step, dy: 0 };
    case "ArrowUp":
      return { dx: 0, dy: -step };
    case "ArrowDown":
      return { dx: 0, dy: step };
    default:
      return null;
  }
}

export function translateAnnotation(a: Annotation, dx: number, dy: number): Annotation {
  switch (a.type) {
    case "line":
    case "arrow":
      return {
        ...a,
        x1: a.x1 + dx,
        y1: a.y1 + dy,
        x2: a.x2 + dx,
        y2: a.y2 + dy,
      };
    case "ink":
      return { ...a, points: a.points.map(([x, y]) => [x + dx, y + dy]) };
    default:
      return { ...a, x: a.x + dx, y: a.y + dy };
  }
}

/** Rotate view coordinates clockwise with the page, preserving the PDF location. */
export function rotateWithPage(a: Annotation, height: number, font?: PDFFont): Annotation {
  switch (a.type) {
    case "line":
    case "arrow":
      return { ...a, x1: height - a.y1, y1: a.x1, x2: height - a.y2, y2: a.x2 };
    case "ink":
      return { ...a, points: a.points.map(([x, y]) => [height - y, x]) };
    case "text":
    case "image":
    case "signature":
    case "underline":
    case "strike": {
      const layout = a.type === "text" && font ? layoutText(a, font) : null;
      const w = layout?.width ?? a.w;
      const h = layout?.height ?? a.h;
      return {
        ...a,
        x: height - a.y - (h + w) / 2,
        y: a.x + (w - h) / 2,
        rotation: ((a.rotation ?? 0) + 90) % 360,
      };
    }
    default:
      return { ...a, x: height - a.y - a.h, y: a.x, w: a.h, h: a.w };
  }
}

/** Project the pointer delta onto the box axes and keep the opposite corner fixed. */
export function resizeAnnotation(
  a: Annotation,
  dx: number,
  dy: number,
  font?: PDFFont | null,
): Annotation {
  if (!("w" in a)) return a;
  const angle = "rotation" in a ? ((a.rotation ?? 0) * Math.PI) / 180 : 0;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  let w = Math.max(4, a.w + cos * dx + sin * dy);
  let h = Math.max(4, a.h - sin * dx + cos * dy);
  if (a.type === "text" && font) {
    const layout = layoutText({ ...a, w, h }, font);
    w = layout.width;
    h = layout.height;
  }
  const dw = w - a.w;
  const dh = h - a.h;
  return {
    ...a,
    x: a.x + ((cos - 1) * dw - sin * dh) / 2,
    y: a.y + (sin * dw + (cos - 1) * dh) / 2,
    w,
    h,
  };
}
