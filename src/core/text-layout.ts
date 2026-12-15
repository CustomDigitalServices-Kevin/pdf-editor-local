import type { PDFFont } from "@cantoo/pdf-lib";
import type { TextAnnot } from "./types";
import { isHandwritingFont } from "./fonts";

/** Lay out in view points so zoom never changes the line breaks. */
export function layoutText(a: TextAnnot, font: PDFFont) {
  // Standard font metrics include pair kerning, but Tj only advances by
  // individual glyph widths. Sum in font units before scaling to points.
  const advances = new Map<string, number>();
  const measure = (s: string) => {
    if (isHandwritingFont(a.fontFamily)) return font.widthOfTextAtSize(s, a.fontSize);
    let units = 0;
    for (const c of s) {
      let advance = advances.get(c);
      if (advance === undefined) {
        advance = font.widthOfTextAtSize(c, 1000);
        advances.set(c, advance);
      }
      units += advance;
    }
    return (units * a.fontSize) / 1000;
  };
  const rows: string[] = [];
  let width = a.w;
  for (const paragraph of a.text.replaceAll("\t", "    ").split(/\r\n?|\n/)) {
    let line = "";
    // Keep no-break, figure and narrow no-break spaces inside a word.
    for (const token of paragraph.match(/[\S\u00a0\u2007\u202f]+|\s/gu) ?? []) {
      if (line && measure(line + token) > width) {
        rows.push(line);
        line = "";
      }
      if (measure(token) <= width) {
        line += token;
        continue;
      }
      // Split long words by code point, keeping at least one glyph per line.
      for (const c of token) {
        if (line && measure(line + c) > width) {
          rows.push(line);
          line = "";
        }
        width = Math.max(width, measure(c));
        line += c;
      }
    }
    rows.push(line);
  }
  const ascent = font.heightAtSize(a.fontSize, { descender: false });
  const lineHeight = Math.max(a.fontSize * 1.15, font.heightAtSize(a.fontSize));
  const lines = rows.map((text, i) => {
    const length = measure(text);
    const space = width - length;
    const x = a.align === "right" ? space : a.align === "center" ? space / 2 : 0;
    return { text, length, x, y: ascent + i * lineHeight };
  });
  return { lines, width, height: Math.max(a.h, rows.length * lineHeight), lineHeight };
}
