// Export orchestrator: turn an EditorDoc into final PDF bytes, 100% client-side.
//
// Two paths:
//   - identity plan  -> mutate the loaded document (keeps the interactive
//     AcroForm; no flatten, so advisor's checkbox/radio flatten bugs never bite)
//   - changed plan   -> rebuild via copyPages; if a form was filled, flatten it
//     first so the values survive as page content.

import { PDFArray, PDFDocument, PDFName, PDFNumber, StandardFonts } from "@cantoo/pdf-lib";
import type { PDFDocument as PDFDoc, PDFFont, PDFImage } from "@cantoo/pdf-lib";
import type { Font } from "@pdf-lib/fontkit";
import type {
  EditorDoc,
  Annotation,
  PageGeometry,
  StandardFontKey,
  HandwritingFontKey,
  FontKey,
  ImageAnnot,
} from "./types";
import { HANDWRITING_FONTS, isHandwritingFont } from "./fonts";
import { isIdentityPlan, buildFinalDocument, applyRotations, pageReferences } from "./pages";
import { fillForm } from "./forms";
import { attachLink } from "./links";
import { rectOverlayToPdf } from "./coords";
import {
  bakeShape,
  bakeLine,
  bakeInk,
  bakeMarkup,
  bakeWhiteout,
  bakeImage,
  bakeText,
} from "./annotations/bake";

const FONT_MAP: Record<StandardFontKey, StandardFonts> = {
  Helvetica: StandardFonts.Helvetica,
  "Helvetica-Bold": StandardFonts.HelveticaBold,
  "Helvetica-Oblique": StandardFonts.HelveticaOblique,
  "Helvetica-BoldOblique": StandardFonts.HelveticaBoldOblique,
  "Times-Roman": StandardFonts.TimesRoman,
  "Times-Bold": StandardFonts.TimesRomanBold,
  "Times-Italic": StandardFonts.TimesRomanItalic,
  "Times-BoldItalic": StandardFonts.TimesRomanBoldItalic,
  Courier: StandardFonts.Courier,
  "Courier-Bold": StandardFonts.CourierBold,
  "Courier-Oblique": StandardFonts.CourierOblique,
  "Courier-BoldOblique": StandardFonts.CourierBoldOblique,
};

export type ExportInput = {
  originalBytes: Uint8Array;
  onMissingLink?: () => void;
  onTextOverflow?: (pageNumber: number) => void;
  doc: EditorDoc;
  /** docId -> raw bytes, for pages imported from other PDFs. */
  importedBytes?: Map<string, Uint8Array>;
  /**
   * TTF bytes of a bundled handwriting font (browser: fetched asset; tests:
   * read from src/fonts). Required only when a text box uses one.
   */
  loadFontBytes?: (key: HandwritingFontKey) => Promise<Uint8Array>;
};

export class UnsupportedCharacters extends Error {
  constructor(
    readonly characters: string[],
    readonly suggestion?: string,
  ) {
    super(`Unsupported characters: ${characters.join(" ")}`);
  }
}

async function suggestedFont(characters: Set<string>, load: ExportInput["loadFontBytes"]) {
  if (!load) return;
  const { default: fontkit } = await import("@pdf-lib/fontkit");
  for (const { key, label } of HANDWRITING_FONTS) {
    try {
      const font = fontkit.create(await load(key));
      if ([...characters].every((c) => font.hasGlyphForCodePoint(c.codePointAt(0) ?? 0))) {
        return label;
      }
    } catch {
      // An unavailable font cannot be recommended offline.
    }
  }
}

export async function embedTextFont(
  target: PDFDoc,
  key: FontKey,
  loader: ExportInput["loadFontBytes"],
  onFace?: (face: Font) => void,
) {
  if (!isHandwritingFont(key)) return target.embedStandardFont(FONT_MAP[key]);
  if (!loader) throw new Error(`exportPdf: handwriting font "${key}" needs loadFontBytes`);
  const { default: fontkit } = await import("@pdf-lib/fontkit");
  target.registerFontkit({
    create(bytes, name) {
      const face = fontkit.create(bytes, name);
      onFace?.(face);
      return face;
    },
  });
  return target.embedFont(await loader(key), { subset: true, customName: key });
}

export async function exportPdf(input: ExportInput): Promise<Uint8Array> {
  const { doc } = input;
  const original = await PDFDocument.load(input.originalBytes);
  const identity = isIdentityPlan(doc.pages, original.getPageCount());
  const hasForm = Object.keys(doc.form).length > 0;

  let target: PDFDoc;
  if (identity) {
    target = original;
    fillForm(target, doc.form);
    applyRotations(target.getPages(), doc.pages);
  } else {
    if (hasForm) {
      fillForm(original, doc.form);
      try {
        original.getForm().flatten();
      } catch {
        // Flatten can throw on some checkbox/radio layouts (advisor); the
        // filled text fields still survive, so we continue rather than abort.
      }
    }
    const importedDocs = new Map<string, PDFDoc>();
    for (const [id, bytes] of input.importedBytes ?? new Map<string, Uint8Array>()) {
      importedDocs.set(id, await PDFDocument.load(bytes));
    }
    target = await buildFinalDocument(original, doc.pages, importedDocs, input.onMissingLink);
  }

  const pages = target.getPages();

  const fontCache = new Map<FontKey, PDFFont>();
  const faces = new Map<FontKey, Font>();
  const getFont = async (key: FontKey): Promise<PDFFont> => {
    const cached = fontCache.get(key);
    if (cached) return cached;
    const font = await embedTextFont(target, key, input.loadFontBytes, (face) =>
      faces.set(key, face),
    );
    fontCache.set(key, font);
    return font;
  };

  // Check before encoding: standard fonts can silently replace glyphs with "?".
  const missing = new Set<string>();
  const affected = new Set<string>();
  for (const a of doc.annotations) {
    if (a.type !== "text" || !pages[a.page]) continue;
    const font = await getFont(a.fontFamily);
    // A cmap can list characters whose glyph is .notdef (index zero).
    const face = faces.get(a.fontFamily);
    const supported = face ? undefined : new Set(font.getCharacterSet());
    const chars = new Set(a.text.replace(/[\r\n\t]/g, ""));
    const absent = [...chars].filter((c) => {
      const code = c.codePointAt(0) ?? 0;
      return !(face ? face.hasGlyphForCodePoint(code) : supported?.has(code));
    });
    if (absent.length) {
      for (const c of absent) missing.add(c);
      for (const c of chars) affected.add(c);
    }
  }
  if (missing.size) {
    const suggestion = await suggestedFont(affected, input.loadFontBytes).catch(() => undefined);
    throw new UnsupportedCharacters([...missing], suggestion);
  }

  const imageCache = new Map<string, PDFImage>();
  const getImage = async (a: ImageAnnot): Promise<PDFImage> => {
    const cached = imageCache.get(a.id);
    if (cached) return cached;
    const img =
      a.mime === "image/png" ? await target.embedPng(a.bytes) : await target.embedJpg(a.bytes);
    imageCache.set(a.id, img);
    return img;
  };

  const destinations = pageReferences(doc.pages, pages);

  const geomFor = (pageIndex: number): PageGeometry | null => {
    const page = pages[pageIndex];
    if (!page) return null;
    // PDF.js displays the intersection, falling back to MediaBox if empty.
    const readBox = (name: string) => {
      const raw = page.node.getInheritableAttribute(PDFName.of(name));
      const array = page.doc.context.lookup(raw);
      if (!(array instanceof PDFArray) || array.size() !== 4) return;
      if (!array.asArray().every((n) => page.doc.context.lookup(n) instanceof PDFNumber)) return;
      const box = array.asRectangle();
      if (box.width > 0 && box.height > 0) return box;
    };
    const media = readBox("MediaBox") ?? { x: 0, y: 0, width: 612, height: 792 };
    const crop = readBox("CropBox") ?? media;
    const x = Math.max(media.x, crop.x);
    const y = Math.max(media.y, crop.y);
    const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
    const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
    const box = width > 0 && height > 0 ? { x, y, width, height } : media;
    const angle = page.getRotation().angle;
    const rotation = (((angle % 360) + 360) % 360) as PageGeometry["rotation"];
    const unit = page.node.lookup(PDFName.of("UserUnit"));
    const scale = unit instanceof PDFNumber && unit.asNumber() > 0 ? unit.asNumber() : 1;
    return { x: box.x, y: box.y, widthPt: box.width, heightPt: box.height, scale, rotation };
  };

  for (const a of doc.annotations) {
    const page = pages[a.page];
    const geom = geomFor(a.page);
    if (!page || !geom) continue; // annotation on a deleted page: skip
    if (a.type === "link") {
      const ref = a.target.kind === "page" ? destinations.get(a.target.value) : undefined;
      if (!attachLink(page, rectOverlayToPdf(a, geom), a.target, ref)) input.onMissingLink?.();
    } else if (a.type === "text") {
      const overflow = bakeText(
        page,
        a,
        geom,
        await getFont(a.fontFamily),
        faces.get(a.fontFamily),
      );
      if (overflow) input.onTextOverflow?.(a.page + 1);
    } else {
      await bakeAnnotation(page, a, geom, getImage);
    }
  }

  return target.save();
}

async function bakeAnnotation(
  page: import("@cantoo/pdf-lib").PDFPage,
  a: Exclude<Annotation, { type: "link" | "text" }>,
  geom: PageGeometry,
  getImage: (a: ImageAnnot) => Promise<PDFImage>,
): Promise<void> {
  switch (a.type) {
    case "rect":
    case "ellipse":
      bakeShape(page, a, geom);
      break;
    case "line":
    case "arrow":
      bakeLine(page, a, geom);
      break;
    case "ink":
      bakeInk(page, a, geom);
      break;
    case "highlight":
    case "underline":
    case "strike":
      bakeMarkup(page, a, geom);
      break;
    case "whiteout":
      bakeWhiteout(page, a, geom);
      break;
    case "image":
    case "signature":
      bakeImage(page, a, geom, await getImage(a));
      break;
  }
}
