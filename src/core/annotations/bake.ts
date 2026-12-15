// Bake overlay annotations onto a PDF page (@cantoo/pdf-lib).

import { rgb, degrees, PDFDict, PDFName } from "@cantoo/pdf-lib";
import type { PDFPage, PDFFont, PDFImage } from "@cantoo/pdf-lib";
import type { Font } from "@pdf-lib/fontkit";
import { layoutText } from "../text-layout";
import { fontCss } from "../fonts";
import {
  effectiveRotation,
  pointOverlayToPdf,
  rectOverlayToPdf,
  lengthOverlayToPdf,
} from "../coords";
import type {
  PageGeometry,
  Rect,
  Rgb,
  ShapeAnnot,
  LineAnnot,
  InkAnnot,
  MarkupAnnot,
  WhiteoutAnnot,
  ImageAnnot,
  TextAnnot,
} from "../types";

const color = (c: Rgb) => rgb(c.r, c.g, c.b);
const HIGHLIGHT_OPACITY = 0.4;

export function bakeShape(page: PDFPage, a: ShapeAnnot, geom: PageGeometry): void {
  const r = rectOverlayToPdf(a, geom);
  // Assemble only the defined options: exactOptionalPropertyTypes forbids
  // passing an explicit `undefined` for an optional Color property.
  const strokeOpts = a.stroke
    ? {
        borderColor: color(a.stroke),
        borderWidth: lengthOverlayToPdf(a.strokeWidth, geom),
        borderOpacity: a.opacity,
      }
    : {};
  const fillOpts = a.fill ? { color: color(a.fill), opacity: a.opacity } : {};
  if (a.type === "ellipse") {
    page.drawEllipse({
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      xScale: r.width / 2,
      yScale: r.height / 2,
      ...strokeOpts,
      ...fillOpts,
    });
  } else {
    page.drawRectangle({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      ...strokeOpts,
      ...fillOpts,
    });
  }
}

function drawSegment(
  page: PDFPage,
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  stroke: Rgb,
  thickness: number,
): void {
  page.drawLine({ start: p1, end: p2, thickness, color: color(stroke) });
}

export function bakeLine(page: PDFPage, a: LineAnnot, geom: PageGeometry): void {
  const p1 = pointOverlayToPdf(a.x1, a.y1, geom);
  const p2 = pointOverlayToPdf(a.x2, a.y2, geom);
  const thickness = lengthOverlayToPdf(a.strokeWidth, geom);
  drawSegment(page, p1, p2, a.stroke, thickness);

  if (a.type === "arrow") {
    // Two head segments at 25 degrees off the shaft, length scaled to the line.
    const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x);
    const head = Math.max(lengthOverlayToPdf(6, geom), thickness * 4);
    const spread = (25 * Math.PI) / 180;
    for (const sign of [1, -1]) {
      const a2 = angle + Math.PI + sign * spread;
      drawSegment(
        page,
        p2,
        { x: p2.x + head * Math.cos(a2), y: p2.y + head * Math.sin(a2) },
        a.stroke,
        thickness,
      );
    }
  }
}

export function bakeInk(page: PDFPage, a: InkAnnot, geom: PageGeometry): void {
  if (a.points.length < 2) return;
  const thickness = lengthOverlayToPdf(a.strokeWidth, geom);
  const pts = a.points.map(([x, y]) => pointOverlayToPdf(x, y, geom));
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    if (prev && cur) drawSegment(page, prev, cur, a.stroke, thickness);
  }
}

export function bakeMarkup(page: PDFPage, a: MarkupAnnot, geom: PageGeometry): void {
  const r = rectOverlayToPdf(a, geom);
  if (a.type === "highlight") {
    page.drawRectangle({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      color: color(a.color),
      opacity: HIGHLIGHT_OPACITY,
    });
    return;
  }
  // underline sits near the bottom, strike through the middle.
  const y = a.h * (a.type === "underline" ? 0.92 : 0.5);
  const point = a.rotation
    ? orientedBox({ ...a, rotation: a.rotation }, geom).anchor
    : (x: number, y: number) => pointOverlayToPdf(a.x + x, a.y + y, geom);
  page.drawLine({
    start: point(0, y),
    end: point(a.w, y),
    thickness: lengthOverlayToPdf(Math.max(1, a.h * 0.06), geom),
    color: color(a.color),
  });
}

export function bakeWhiteout(page: PDFPage, a: WhiteoutAnnot, geom: PageGeometry): void {
  const r = rectOverlayToPdf(a, geom);
  page.drawRectangle({
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    color: rgb(1, 1, 1),
    opacity: 1,
  });
}

// CSS turns the box about its center. PDF draw calls rotate about their
// anchors, so rotate each anchor's offset from that same center as well.
function orientedBox(a: Rect & { rotation: number }, geom: PageGeometry) {
  const center = pointOverlayToPdf(a.x + a.w / 2, a.y + a.h / 2, geom);
  const angle = (360 - effectiveRotation(a.rotation, geom)) % 360;
  const radians = (angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const anchor = (x: number, y: number) => {
    const dx = (x - a.w / 2) / geom.scale;
    const dy = (a.h / 2 - y) / geom.scale;
    return {
      x: center.x + cos * dx - sin * dy,
      y: center.y + sin * dx + cos * dy,
      rotate: degrees(angle),
    };
  };
  return {
    anchor,
    bounds: { ...anchor(0, a.h), width: a.w / geom.scale, height: a.h / geom.scale },
  };
}

export function bakeImage(page: PDFPage, a: ImageAnnot, geom: PageGeometry, image: PDFImage): void {
  // drawImage registers its XObject in place, even when pages share resources.
  const resources = page.node.Resources()?.clone();
  if (resources) {
    const key = PDFName.of("XObject");
    const objects = resources.lookupMaybe(key, PDFDict);
    if (objects) resources.set(key, objects.clone());
    page.node.set(PDFName.of("Resources"), resources);
  }
  page.drawImage(image, orientedBox(a, geom).bounds);
}

/** Return whether a nonempty line extends beyond the visible page. */
export function bakeText(
  page: PDFPage,
  a: TextAnnot,
  geom: PageGeometry,
  font: PDFFont,
  face?: Font,
): boolean {
  const { lines, width, height } = layoutText(a, font);
  const box = orientedBox({ ...a, w: width, h: height }, geom);
  if (a.background) {
    page.drawRectangle({ ...box.bounds, color: color(a.background), opacity: 1 });
  }
  const size = lengthOverlayToPdf(a.fontSize, geom);
  const ascent = font.heightAtSize(a.fontSize, { descender: false });
  const descent = font.heightAtSize(a.fontSize) - ascent;
  const metrics =
    !face && typeof document !== "undefined"
      ? document.createElement("canvas").getContext("2d")
      : null;
  if (metrics) {
    const css = fontCss(a.fontFamily);
    metrics.font = `${css.fontStyle} ${css.fontWeight} ${a.fontSize}px ${css.fontFamily}`;
  }
  let overflow = false;
  const checkBounds = (left: number, right: number, top: number, bottom: number) => {
    for (const x of [left, right]) {
      for (const y of [top, bottom]) {
        const p = box.anchor(x, y);
        if (
          p.x < geom.x - 1e-6 ||
          p.x > geom.x + geom.widthPt + 1e-6 ||
          p.y < geom.y - 1e-6 ||
          p.y > geom.y + geom.heightPt + 1e-6
        )
          overflow = true;
      }
    }
  };
  for (const line of lines) {
    if (!line.text) continue;
    if (face) {
      // Tj advances by glyph widths, but handwriting can extend past either side.
      const scale = a.fontSize / face.unitsPerEm;
      let x = line.x;
      for (const glyph of face.layout(line.text).glyphs) {
        const { minX, maxX, minY, maxY } = glyph.bbox;
        if (minX < maxX && minY < maxY) {
          checkBounds(
            x + minX * scale,
            x + maxX * scale,
            line.y - maxY * scale,
            line.y - minY * scale,
          );
        }
        x += glyph.advanceWidth * scale;
      }
    } else {
      // Include overhang beyond the advance widths, especially for italic glyphs.
      const ink = metrics?.measureText(line.text);
      checkBounds(
        line.x - Math.max(0, ink?.actualBoundingBoxLeft ?? 0),
        line.x + line.length + (ink ? Math.max(0, ink.actualBoundingBoxRight - ink.width) : 0),
        line.y - Math.max(ascent, ink?.actualBoundingBoxAscent ?? 0),
        line.y + Math.max(descent, ink?.actualBoundingBoxDescent ?? 0),
      );
    }
    page.drawText(line.text, {
      ...box.anchor(line.x, line.y),
      size,
      font,
      color: color(a.color),
    });
  }
  return overflow;
}
