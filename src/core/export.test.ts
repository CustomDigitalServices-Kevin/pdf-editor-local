import { describe, it, expect, vi, afterEach } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  PDFDocument,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFString,
  PDFArray,
  PDFRawStream,
  decodePDFRawStream,
} from "@cantoo/pdf-lib";
import { PDFPage } from "@cantoo/pdf-lib";
import { exportPdf } from "./export";
import { buildFinalDocument } from "./pages";
import { handwritingFont } from "./fonts";
import type { EditorDoc, HandwritingFontKey, TextAnnot } from "./types";

/** Node-side font loader: reads the bundled TTF from src/fonts. */
async function loadFontBytes(key: HandwritingFontKey): Promise<Uint8Array> {
  const buf = await readFile(resolve(process.cwd(), "src/fonts", handwritingFont(key).file));
  return new Uint8Array(buf);
}

/** Decoded content streams of a page, concatenated. */
function pageContent(doc: PDFDocument, page: PDFPage): string {
  const contents = page.node.Contents();
  const refs = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
  let text = "";
  for (const ref of refs) {
    const stream = doc.context.lookup(ref);
    if (stream instanceof PDFRawStream) {
      text += new TextDecoder("latin1").decode(decodePDFRawStream(stream).decode());
    }
  }
  return text;
}

/**
 * BaseFont names of the DISTINCT font objects referenced by the pages (pdf-lib
 * registers one resource key per drawText call, all pointing at the same
 * embedded font object).
 */
function baseFonts(doc: PDFDocument): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const page of doc.getPages()) {
    const fonts = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
    if (!fonts) continue;
    for (const [, ref] of fonts.entries()) {
      if (seen.has(ref.toString())) continue;
      seen.add(ref.toString());
      const dict = doc.context.lookupMaybe(ref, PDFDict);
      const base = dict?.get(PDFName.of("BaseFont"));
      if (base) names.push(base.toString());
    }
  }
  return names;
}

function textAnnot(overrides: Partial<TextAnnot>): TextAnnot {
  return {
    id: "t",
    type: "text",
    page: 0,
    x: 50,
    y: 50,
    w: 300,
    h: 40,
    rotation: 0,
    text: "Écrit à la main",
    fontFamily: "Helvetica",
    fontSize: 18,
    color: { r: 0, g: 0, b: 0 },
    align: "left",
    background: null,
    ...overrides,
  };
}

async function onePagePdf(w = 600, h = 800): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  d.addPage([w, h]);
  return d.save();
}

async function twoPageSizedPdf(): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  d.addPage([400, 400]); // page 0: square
  d.addPage([600, 800]); // page 1: portrait
  return d.save();
}

async function pdfWithTextField(name: string): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  const page = d.addPage([600, 800]);
  const form = d.getForm();
  const tf = form.createTextField(name);
  tf.addToPage(page, { x: 50, y: 700, width: 200, height: 20 });
  return d.save();
}

function linkUris(doc: PDFDocument): string[] {
  const uris: string[] = [];
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const dict = annots.lookup(i, PDFDict);
      const subtype = dict.get(PDFName.of("Subtype"));
      if (!subtype || subtype.toString() !== "/Link") continue;
      const action = dict.lookupMaybe(PDFName.of("A"), PDFDict);
      const uri = action?.lookupMaybe(PDFName.of("URI"), PDFString);
      if (uri) uris.push(uri.decodeText());
    }
  }
  return uris;
}

const identity: EditorDoc["pages"] = [
  { id: "p0", source: { kind: "original", index: 0 }, rotation: 0 },
];

describe("exportPdf — text fonts", () => {
  it("warns when the first handwritten glyph extends past the left page edge", async () => {
    const originalBytes = await onePagePdf();
    const onTextOverflow = vi.fn();
    const signature = textAnnot({
      text: "Signature",
      fontFamily: "HomemadeApple",
      fontSize: 36,
      x: 10,
      y: 200,
    });
    for (const x of [50, 10]) {
      await exportPdf({
        originalBytes,
        loadFontBytes,
        onTextOverflow,
        doc: { pages: identity, form: {}, annotations: [{ ...signature, x }] },
      });
      if (x === 50) expect(onTextOverflow).not.toHaveBeenCalled();
    }
    expect(onTextOverflow).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("embeds a handwriting font as a subset with a deterministic BaseFont", async () => {
    const src = await onePagePdf();
    const doc: EditorDoc = {
      pages: identity,
      form: {},
      annotations: [textAnnot({ fontFamily: "Sacramento", text: "Kévin, à bientôt" })],
    };
    const out = await exportPdf({ originalBytes: src, doc, loadFontBytes });
    const reloaded = await PDFDocument.load(out);
    const fonts = baseFonts(reloaded);
    // customName is used verbatim as the BaseFont (pdf-lib CustomFontEmbedder).
    expect(fonts).toContain("/Sacramento");
    // Subset: far smaller than the 80 KB TTF.
    expect(out.length).toBeLessThan(40_000);
  });

  it("embeds each handwriting font only once and keeps standard fonts unembedded", async () => {
    const src = await onePagePdf();
    const doc: EditorDoc = {
      pages: identity,
      form: {},
      annotations: [
        textAnnot({ id: "a", fontFamily: "PatrickHand" }),
        textAnnot({ id: "b", fontFamily: "PatrickHand", y: 120 }),
        textAnnot({ id: "c", fontFamily: "Times-Bold", y: 200 }),
      ],
    };
    const out = await exportPdf({ originalBytes: src, doc, loadFontBytes });
    const fonts = baseFonts(await PDFDocument.load(out));
    expect(fonts.filter((n) => n === "/PatrickHand")).toHaveLength(1);
    expect(fonts).toContain("/Times-Bold");
  });

  it("fails loudly when a handwriting font is used without a loader", async () => {
    const src = await onePagePdf();
    const doc: EditorDoc = {
      pages: identity,
      form: {},
      annotations: [textAnnot({ fontFamily: "Handlee" })],
    };
    await expect(exportPdf({ originalBytes: src, doc })).rejects.toThrow(/loadFontBytes/);
  });

  it("paints the background fill under the text when set", async () => {
    const src = await onePagePdf();
    const doc: EditorDoc = {
      pages: identity,
      form: {},
      annotations: [textAnnot({ background: { r: 1, g: 1, b: 1 } })],
    };
    const out = await exportPdf({ originalBytes: src, doc });
    const reloaded = await PDFDocument.load(out);
    const page = reloaded.getPages()[0];
    if (!page) throw new Error("no page");
    // pdf-lib draws the rectangle as a closed filled path (m/l/h/f) in white
    // (1 1 1 rg), emitted BEFORE the text object (BT).
    const text = pageContent(reloaded, page);
    expect(text).toMatch(/1 1 1 rg[\s\S]*?\bh\nf\b/);
    expect(text.indexOf("1 1 1 rg")).toBeLessThan(text.indexOf("BT"));
  });
});

describe("exportPdf — identity plan", () => {
  it("produces a valid, loadable PDF with the same page count", async () => {
    const src = await onePagePdf();
    const doc: EditorDoc = {
      pages: identity,
      form: {},
      annotations: [
        {
          id: "t1",
          type: "text",
          page: 0,
          x: 50,
          y: 50,
          w: 300,
          h: 40,
          rotation: 0,
          text: "Bonjour à toi, éditeur PDF",
          fontFamily: "Helvetica",
          fontSize: 18,
          color: { r: 0, g: 0, b: 0 },
          align: "left",
          background: null,
        },
        {
          id: "r1",
          type: "rect",
          page: 0,
          x: 40,
          y: 120,
          w: 200,
          h: 80,
          rotation: 0,
          stroke: { r: 0, g: 0, b: 1 },
          strokeWidth: 2,
          fill: null,
          opacity: 1,
        },
      ],
    };
    const out = await exportPdf({ originalBytes: src, doc });
    const reloaded = await PDFDocument.load(out);
    expect(reloaded.getPageCount()).toBe(1);
  });

  it("bakes a clickable URL link annotation with the exact URI", async () => {
    const src = await onePagePdf();
    const doc: EditorDoc = {
      pages: identity,
      form: {},
      annotations: [
        {
          id: "l1",
          type: "link",
          page: 0,
          x: 50,
          y: 50,
          w: 120,
          h: 20,
          target: { kind: "url", value: "https://custom-digital-services.com" },
        },
      ],
    };
    const out = await exportPdf({ originalBytes: src, doc });
    const reloaded = await PDFDocument.load(out);
    expect(linkUris(reloaded)).toContain("https://custom-digital-services.com");
  });

  it("turns an email link into a mailto URI", async () => {
    const src = await onePagePdf();
    const doc: EditorDoc = {
      pages: identity,
      form: {},
      annotations: [
        {
          id: "l2",
          type: "link",
          page: 0,
          x: 10,
          y: 10,
          w: 80,
          h: 16,
          target: { kind: "email", value: "kevin@custom-digital-services.com" },
        },
      ],
    };
    const out = await exportPdf({ originalBytes: src, doc });
    const reloaded = await PDFDocument.load(out);
    expect(linkUris(reloaded)).toContain("mailto:kevin@custom-digital-services.com");
  });

  it("fills an existing text field and keeps it readable (interactive)", async () => {
    const src = await pdfWithTextField("nom");
    const doc: EditorDoc = {
      pages: identity,
      form: { nom: "Kevin Tomas" },
      annotations: [],
    };
    const out = await exportPdf({ originalBytes: src, doc });
    const reloaded = await PDFDocument.load(out);
    expect(reloaded.getForm().getTextField("nom").getText()).toBe("Kevin Tomas");
  });
});

describe("exportPdf — changed plan", () => {
  it("reorders pages (reversed) by rebuilding the document", async () => {
    const src = await twoPageSizedPdf(); // [400x400, 600x800]
    const doc: EditorDoc = {
      pages: [
        { id: "p1", source: { kind: "original", index: 1 }, rotation: 0 },
        { id: "p0", source: { kind: "original", index: 0 }, rotation: 0 },
      ],
      form: {},
      annotations: [],
    };
    const out = await exportPdf({ originalBytes: src, doc });
    const reloaded = await PDFDocument.load(out);
    const sizes = reloaded.getPages().map((p) => p.getSize());
    expect(sizes[0]).toEqual({ width: 600, height: 800 });
    expect(sizes[1]).toEqual({ width: 400, height: 400 });
  });

  it("inserts a blank page and deletes one (1 original -> blank only)", async () => {
    const src = await onePagePdf(500, 500);
    const doc: EditorDoc = {
      pages: [{ id: "blank", source: { kind: "blank", width: 300, height: 300 }, rotation: 0 }],
      form: {},
      annotations: [],
    };
    const out = await exportPdf({ originalBytes: src, doc });
    const reloaded = await PDFDocument.load(out);
    expect(reloaded.getPageCount()).toBe(1);
    const [only] = reloaded.getPages();
    expect(only?.getSize()).toEqual({
      width: 300,
      height: 300,
    });
  });
});

describe("exported overlay geometry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const rotation of [0, 90, 180, 270] as const) {
    it(`maps every annotation to the offset CropBox at ${rotation} degrees`, async () => {
      const pdf = await PDFDocument.create();
      pdf.addPage([600, 800]).setCropBox(50, 100, 500, 600);
      const originalBytes = await pdf.save();
      const rect = vi.spyOn(PDFPage.prototype, "drawRectangle");
      const ellipse = vi.spyOn(PDFPage.prototype, "drawEllipse");
      const segment = vi.spyOn(PDFPage.prototype, "drawLine");
      const image = vi.spyOn(PDFPage.prototype, "drawImage");
      const text = vi.spyOn(PDFPage.prototype, "drawText");
      const box = { page: 0, x: 10, y: 20, w: 80, h: 50 };
      const color = { r: 0, g: 0, b: 0 };
      const stroke = { stroke: color, strokeWidth: 2 };
      const shape = { ...box, ...stroke, opacity: 1, fill: null, rotation: 0 };
      const line = { ...stroke, page: 0, x1: 10, y1: 20, x2: 90, y2: 70 };
      const bytes = new Uint8Array(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      const out = await exportPdf({
        originalBytes,
        doc: {
          pages: [{ id: "p", source: { kind: "original", index: 0 }, rotation }],
          form: {},
          annotations: [
            { ...shape, type: "rect", id: "r" },
            { ...shape, type: "ellipse", id: "e" },
            { ...box, type: "whiteout", id: "w" },
            { ...box, type: "highlight", color, id: "h" },
            { ...box, type: "underline", color, id: "u" },
            { ...box, type: "strike", color, id: "s" },
            { ...line, type: "line", id: "l" },
            {
              ...stroke,
              type: "ink",
              page: 0,
              points: [
                [10, 20],
                [90, 70],
              ],
              id: "i",
            },
            { ...line, type: "arrow", id: "a" },
            { ...box, type: "image", bytes, mime: "image/png", rotation: 0, id: "img" },
            { ...box, type: "signature", bytes, mime: "image/png", rotation: 0, id: "sig" },
            textAnnot({ ...box, text: "A", background: color }),
            {
              ...box,
              type: "link",
              target: { kind: "url", value: "https://example.com" },
              id: "url",
            },
          ],
        },
      });
      const project = (x: number, y: number) =>
        ({
          0: { x: 50 + x, y: 700 - y },
          90: { x: 50 + y, y: 100 + x },
          180: { x: 550 - x, y: 100 + y },
          270: { x: 550 - y, y: 700 - x },
        })[rotation];
      const start = project(10, 20);
      const end = project(90, 70);
      const bounds = {
        x: Math.min(start.x, end.x),
        y: Math.min(start.y, end.y),
        width: Math.abs(start.x - end.x),
        height: Math.abs(start.y - end.y),
      };
      const link = (await PDFDocument.load(out)).getPage(0).node.Annots()?.lookup(0, PDFDict);
      expect(link?.lookup(PDFName.of("Rect"), PDFArray).asRectangle()).toEqual(bounds);
      for (const i of [0, 1, 2]) expect(rect.mock.calls[i]?.[0]).toMatchObject(bounds);
      expect(ellipse.mock.calls[0]?.[0]).toMatchObject(project(50, 45));
      expect(segment.mock.calls[0]?.[0]).toMatchObject({
        start: project(10, 66),
        end: project(90, 66),
      });
      expect(segment.mock.calls[1]?.[0]).toMatchObject({
        start: project(10, 45),
        end: project(90, 45),
      });
      for (const i of [2, 3, 4]) expect(segment.mock.calls[i]?.[0]).toMatchObject({ start, end });
      const anchored = { ...project(10, 70), width: 80, height: 50, rotate: { angle: rotation } };
      expect(rect.mock.calls[3]?.[0]).toMatchObject(anchored);
      expect(image.mock.calls[0]?.[1]).toMatchObject(anchored);
      expect(image.mock.calls[1]?.[1]).toMatchObject(anchored);
      const options = text.mock.calls[0]?.[1];
      const ascent = options?.font?.heightAtSize(18, { descender: false });
      if (!ascent) throw new Error("Missing font");
      const baseline = project(10, 20 + ascent);
      expect(options?.x).toBeCloseTo(baseline.x);
      expect(options?.y).toBeCloseTo(baseline.y);
      expect(options?.rotate?.angle).toBe(rotation);
    });
  }

  it("compensates page rotation around the center of a turned text box", async () => {
    const originalBytes = await onePagePdf();
    const text = vi.spyOn(PDFPage.prototype, "drawText");
    await exportPdf({
      originalBytes,
      doc: {
        pages: [{ id: "p", source: { kind: "original", index: 0 }, rotation: 90 }],
        annotations: [textAnnot({ rotation: 90, text: "A" })],
        form: {},
      },
    });
    const options = text.mock.calls[0]?.[1];
    // Center in the rotated view (200, 70) maps to (70, 200).
    expect(options?.rotate?.angle).toBe(0);
    expect(options?.x).toBeCloseTo(-80);
    expect(options?.y).toBeCloseTo(
      220 - (options?.font?.heightAtSize(18, { descender: false }) ?? 0),
    );
  });
});

it("wraps at words and splits oversized words without dropping text", async () => {
  const originalBytes = await onePagePdf();
  const out = await exportPdf({
    originalBytes,
    doc: {
      pages: identity,
      form: {},
      annotations: [
        textAnnot({ fontFamily: "Courier", fontSize: 10, w: 30, text: "ABC DEF\n123456789" }),
      ],
    },
  });
  const doc = await PDFDocument.load(out);
  const lines = [...pageContent(doc, doc.getPage(0)).matchAll(/<([\dA-F]+)> Tj/gi)].map((m) =>
    Buffer.from(m[1] ?? "", "hex").toString(),
  );
  expect(lines.map((line) => line.trimEnd())).toEqual(["ABC", "DEF", "12345", "6789"]);
});

it("wraps the entire amount at a regular space before non-breaking spaces", async () => {
  const out = await exportPdf({
    originalBytes: await onePagePdf(),
    doc: {
      pages: identity,
      form: {},
      annotations: [
        textAnnot({ text: "Total à régler : 1\u00a0234,56\u00a0€", w: 120, fontSize: 14 }),
      ],
    },
  });
  const doc = await PDFDocument.load(out);
  const lines = [...pageContent(doc, doc.getPage(0)).matchAll(/<([\dA-F]+)> Tj/gi)].map((m) =>
    Buffer.from(m[1] ?? "", "hex").toString("latin1"),
  );
  // WinAnsi encodes the euro sign as byte 0x80.
  expect(lines).toEqual(["Total à régler : ", "1\u00a0234,56\u00a0\x80"]);
});

it("wraps Helvetica by the unkerned advances emitted by Tj", async () => {
  const text = "AV".repeat(13);
  const out = await exportPdf({
    originalBytes: await onePagePdf(400, 400),
    doc: {
      pages: identity,
      form: {},
      annotations: [textAnnot({ text, x: 180, y: 189, w: 220, fontSize: 14 })],
    },
  });
  const doc = await PDFDocument.load(out);
  const lines = [...pageContent(doc, doc.getPage(0)).matchAll(/<([\dA-F]+)> Tj/gi)].map((m) =>
    Buffer.from(m[1] ?? "", "hex").toString(),
  );
  expect(lines).toEqual([text.slice(0, 23), text.slice(23)]);
});

it("rejects a handwriting character mapped to glyph zero", async () => {
  await expect(
    exportPdf({
      originalBytes: await onePagePdf(),
      loadFontBytes,
      doc: {
        pages: identity,
        form: {},
        annotations: [textAnnot({ fontFamily: "PatrickHand", text: "A\uffffB" })],
      },
    }),
  ).rejects.toMatchObject({ characters: ["\uffff"], suggestion: undefined });
});

it("refuses silent character replacement in standard and handwriting fonts", async () => {
  const originalBytes = await onePagePdf();
  for (const fontFamily of ["Helvetica", "PatrickHand"] as const) {
    await expect(
      exportPdf({
        originalBytes,
        loadFontBytes,
        doc: { pages: identity, form: {}, annotations: [textAnnot({ fontFamily, text: "é🙂🙂" })] },
      }),
    ).rejects.toMatchObject({ characters: ["🙂"] });
  }
});

it("converts a link placed at 70 pixels at 70 percent zoom with UserUnit 2", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  page.setCropBox(50, 100, 500, 600);
  page.node.set(PDFName.of("UserUnit"), pdf.context.obj(2));
  const center = 70 / 0.7;
  const out = await exportPdf({
    originalBytes: await pdf.save(),
    doc: {
      pages: identity,
      form: {},
      annotations: [
        {
          id: "l",
          page: 0,
          type: "link",
          x: center - 80,
          y: center - 14,
          w: 160,
          h: 28,
          target: { kind: "url", value: "https://example.com" },
        },
      ],
    },
  });
  const link = (await PDFDocument.load(out)).getPage(0).node.Annots()?.lookup(0, PDFDict);
  expect(link?.lookup(PDFName.of("Rect"), PDFArray).asRectangle()).toEqual({
    x: 60,
    y: 643,
    width: 80,
    height: 14,
  });
});

it.each([
  [0, 0],
  [20, 40],
])("falls back to the visible MediaBox at (%i, %i) for a truncated CropBox", async (x, y) => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([400, 400]);
  page.setMediaBox(x, y, 400, 400);
  page.node.set(PDFName.of("CropBox"), pdf.context.obj([50, 100, 550]));
  const originalBytes = await pdf.save();
  const draw = vi.spyOn(PDFPage.prototype, "drawRectangle");
  try {
    const out = await exportPdf({
      originalBytes,
      doc: {
        pages: identity,
        form: {},
        annotations: [
          {
            id: "r",
            page: 0,
            type: "rect",
            x: 10,
            y: 20,
            w: 80,
            h: 50,
            rotation: 0,
            stroke: { r: 0, g: 0, b: 0 },
            strokeWidth: 2,
            opacity: 1,
            fill: null,
          },
        ],
      },
    });
    expect(draw.mock.calls[0]?.[0]).toMatchObject({ x: x + 10, y: y + 330, width: 80, height: 50 });
    expect((await PDFDocument.load(out)).getPageCount()).toBe(1);
  } finally {
    draw.mockRestore();
  }
});

it("retargets an exported internal link after reopening and reordering", async () => {
  const source = await PDFDocument.load(await twoPageSizedPdf());
  source.getPage(1).drawText("CONFIDENTIEL");
  const originalBytes = await source.save();
  const second = { id: "p1", source: { kind: "original", index: 1 }, rotation: 0 } as const;
  const saved = await exportPdf({
    originalBytes,
    doc: {
      pages: [...identity, second],
      form: {},
      annotations: [
        {
          id: "l",
          page: 0,
          type: "link",
          x: 10,
          y: 20,
          w: 80,
          h: 20,
          target: { kind: "page", value: second.id },
        },
      ],
    },
  });
  const reordered = await exportPdf({
    originalBytes: saved,
    doc: {
      pages: [
        { ...second, id: "new-1" },
        { id: "new-0", source: { kind: "original", index: 0 }, rotation: 0 },
      ],
      form: {},
      annotations: [],
    },
  });
  const doc = await PDFDocument.load(reordered);
  const link = doc.getPage(1).node.Annots()?.lookup(0, PDFDict);
  const destination = link?.lookup(PDFName.of("Dest"), PDFArray);
  expect(destination?.get(0).toString()).toBe(doc.getPage(0).ref.toString());
  expect(destination?.get(1).toString()).toBe("/Fit");
  const omitted = vi.fn();
  const deleted = await exportPdf({
    originalBytes: saved,
    onMissingLink: omitted,
    doc: { pages: identity, form: {}, annotations: [] },
  });
  const result = await PDFDocument.load(deleted);
  expect(result.getPage(0).node.Annots()?.size() ?? 0).toBe(0);
  expect(omitted).toHaveBeenCalledOnce();
  const objects = result.context.enumerateIndirectObjects().map(([, object]) => object);
  const marker = Buffer.from("CONFIDENTIEL").toString("hex").toUpperCase();
  const savedDoc = await PDFDocument.load(saved);
  expect(pageContent(savedDoc, savedDoc.getPage(1))).toContain(marker);
  for (const object of objects) {
    if (object instanceof PDFRawStream) {
      expect(new TextDecoder().decode(decodePDFRawStream(object).decode())).not.toContain(marker);
    }
  }
  expect(
    objects.filter(
      (object) =>
        object instanceof PDFDict && object.lookup(PDFName.of("Type")) === PDFName.of("Page"),
    ),
  ).toHaveLength(1);
});

it("excludes deleted page content reached through a shared form field", async () => {
  const source = await PDFDocument.load(await twoPageSizedPdf());
  const field = source.getForm().createTextField("shared");
  for (const page of source.getPages()) {
    field.addToPage(page, { x: 30, y: 100, width: 120, height: 20 });
  }
  source.getPage(1).drawText("CONFIDENTIEL");
  const saved = await exportPdf({
    originalBytes: await source.save(),
    doc: {
      pages: [...identity, { id: "p1", source: { kind: "original", index: 1 }, rotation: 0 }],
      form: {},
      annotations: [
        {
          id: "link",
          type: "link",
          page: 0,
          x: 10,
          y: 20,
          w: 80,
          h: 20,
          target: { kind: "page", value: "p1" },
        },
      ],
    },
  });
  const marker = Buffer.from("CONFIDENTIEL").toString("hex").toUpperCase();
  const reopened = await PDFDocument.load(saved);
  expect(pageContent(reopened, reopened.getPage(1))).toContain(marker);
  const onMissingLink = vi.fn();
  const out = await exportPdf({
    originalBytes: saved,
    onMissingLink,
    doc: { pages: identity, annotations: [], form: {} },
  });
  const result = await PDFDocument.load(out);
  expect(onMissingLink).toHaveBeenCalledOnce();
  expect(result.getPageCount()).toBe(1);
  const retained = result.getPage(0);
  const annotations = retained.node.Annots();
  expect(annotations?.size()).toBe(1);
  const widget = annotations?.lookup(0, PDFDict);
  expect(widget?.get(PDFName.of("Subtype"))).toBe(PDFName.of("Widget"));
  for (const [, object] of result.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream) {
      expect(new TextDecoder().decode(decodePDFRawStream(object).decode())).not.toContain(marker);
    }
  }
  expect(widget?.get(PDFName.of("P"))?.toString()).toBe(retained.ref.toString());
});

it("keeps the qualified name and inherited attributes of a retained field", async () => {
  const source = await PDFDocument.load(await twoPageSizedPdf());
  const context = source.context;
  const group = context.obj({
    T: PDFString.of("Client"),
    FT: "Tx",
    V: PDFString.of("Martin"),
    DV: PDFString.of("Durand"),
    Ff: 1,
    DA: PDFString.of("/Helv 12 Tf"),
    Q: 2,
    MaxLen: 40,
    Opt: [PDFString.of("Martin")],
  });
  const parent = context.register(group);
  const children = source.getPages().map((page, index) => {
    const widget = context.obj({
      Subtype: "Widget",
      T: PDFString.of(index ? "IBAN" : "Nom"),
      Parent: parent,
      Rect: [10, 10, 80, 40],
    });
    if (index) widget.set(PDFName.of("V"), PDFString.of("FR123456789"));
    const ref = context.register(widget);
    page.node.addAnnot(ref);
    return ref;
  });
  group.set(PDFName.of("Kids"), context.obj(children));
  const out = await buildFinalDocument(source, identity, new Map());
  const result = await PDFDocument.load(await out.save());
  const field = result.getPage(0).node.Annots()?.lookup(0, PDFDict);
  const inherited = field?.lookup(PDFName.Parent, PDFDict);
  expect(inherited?.lookup(PDFName.of("T"), PDFString).decodeText()).toBe("Client");
  expect(field?.lookup(PDFName.of("T"), PDFString).decodeText()).toBe("Nom");
  for (const key of ["FT", "V", "DV", "Ff", "DA", "Q", "MaxLen", "Opt"]) {
    expect(inherited?.get(PDFName.of(key))?.toString()).toBe(
      group.get(PDFName.of(key))?.toString(),
    );
  }
  for (const [, object] of result.context.enumerateIndirectObjects()) {
    if (object instanceof PDFDict) expect(object.toString()).not.toContain("FR123456789");
  }
});

async function checkDeletedSiblingField(reopen: boolean) {
  const source = await PDFDocument.load(await twoPageSizedPdf());
  const form = source.getForm();
  for (const [index, name, value] of [
    [0, "Client.Nom", "Martin"],
    [1, "Client.IBAN", "FR123456789"],
  ] as const) {
    const field = form.createTextField(name);
    field.addToPage(source.getPage(index), { x: 30, y: 100, width: 250, height: 24 });
    field.setText(value);
  }
  let originalBytes = await source.save();
  const pages = [...identity];
  if (reopen) {
    pages.push({ id: "blank", source: { kind: "blank", width: 400, height: 400 }, rotation: 0 });
    originalBytes = await exportPdf({
      originalBytes,
      doc: {
        pages: [...pages, { id: "p1", source: { kind: "original", index: 1 }, rotation: 0 }],
        form: {},
        annotations: [],
      },
    });
    pages[1] = { id: "blank", source: { kind: "original", index: 1 }, rotation: 0 };
  }
  const inspect = async (bytes: Uint8Array) => {
    const doc = await PDFDocument.load(bytes);
    const values: string[] = [];
    let appearances = "";
    for (const [, object] of doc.context.enumerateIndirectObjects()) {
      if (object instanceof PDFDict) {
        const value = object.lookup(PDFName.of("V"));
        if (value instanceof PDFHexString || value instanceof PDFString)
          values.push(value.decodeText());
      } else if (object instanceof PDFRawStream) {
        appearances += new TextDecoder().decode(decodePDFRawStream(object).decode());
      }
    }
    return { values, appearances };
  };
  const iban = Buffer.from("FR123456789").toString("hex").toUpperCase();
  const before = await inspect(originalBytes);
  expect(before.values).toContain("FR123456789");
  expect(before.appearances).toContain(iban);
  const out = await exportPdf({
    originalBytes,
    doc: { pages, annotations: [], form: {} },
  });
  const after = await inspect(out);
  expect(after.values).toContain("Martin");
  expect(after.appearances).toContain(Buffer.from("Martin").toString("hex").toUpperCase());
  expect(after.values).not.toContain("FR123456789");
  expect(after.appearances).not.toContain(iban);
}

it("removes the value and appearance of a deleted sibling field", () =>
  checkDeletedSiblingField(false));

it("removes sibling field data after inserting a blank page and reopening", () =>
  checkDeletedSiblingField(true));

const signaturePng = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function expectDrawnImage(doc: PDFDocument) {
  const page = doc.getPage(0);
  const objects = page.node.Resources()?.lookup(PDFName.of("XObject"), PDFDict);
  const [name] = objects?.keys() ?? [];
  expect(objects?.keys()).toHaveLength(1);
  if (!name) throw new Error("Missing image name");
  expect(pageContent(doc, page)).toContain(`${name.toString()} Do`);
  const image = objects?.lookup(name);
  if (!(image instanceof PDFRawStream)) throw new Error("Missing image stream");
  expect(image.dict.get(PDFName.of("Subtype"))).toBe(PDFName.of("Image"));
}

it("keeps a logo drawn on both pages when deleting one page", async () => {
  const doc = await PDFDocument.create();
  const logo = await doc.embedPng(signaturePng);
  for (let i = 0; i < 2; i++) {
    doc.addPage([595, 842]).drawImage(logo, { x: 20, y: 780, width: 60, height: 30 });
  }
  const src = await PDFDocument.load(await doc.save());
  const out = await buildFinalDocument(src, identity, new Map());
  expect(out.getPageCount()).toBe(1);
  expectDrawnImage(await PDFDocument.load(await out.save()));
});

it("keeps the editor signature on the remaining page when both use the same PNG", async () => {
  const signed = await exportPdf({
    originalBytes: await twoPageSizedPdf(),
    doc: {
      pages: [...identity, { id: "p1", source: { kind: "original", index: 1 }, rotation: 0 }],
      form: {},
      annotations: [0, 1].map((page) => ({
        type: "signature",
        id: String(page),
        page,
        x: 50,
        y: 50,
        w: 80,
        h: 40,
        rotation: 0,
        mime: "image/png",
        bytes: signaturePng,
      })),
    },
  });
  const out = await exportPdf({
    originalBytes: signed,
    doc: { pages: identity, annotations: [], form: {} },
  });
  const doc = await PDFDocument.load(out);
  expect(doc.getPageCount()).toBe(1);
  expectDrawnImage(doc);
});

it("prunes unused image names per page without changing shared source resources", async () => {
  const doc = await PDFDocument.create();
  const shared = doc.context.register(doc.context.obj({ XObject: {} }));
  for (const page of [doc.addPage(), doc.addPage()]) {
    const image = await doc.embedPng(signaturePng);
    page.node.set(PDFName.of("Resources"), shared);
    page.drawImage(image, { x: 10, y: 20, width: 40, height: 20 });
    // drawImage inlines Resources. Keep the shared reference across serialization.
    page.node.set(PDFName.Resources, shared);
  }
  const src = await PDFDocument.load(await doc.save());
  const resources = src.getPage(0).node.Resources();
  const before = resources?.toString();
  const names = resources?.lookup(PDFName.XObject, PDFDict).keys();
  expect(names).toHaveLength(2);
  const out = await buildFinalDocument(src, identity, new Map());
  expectDrawnImage(await PDFDocument.load(await out.save()));
  for (const page of src.getPages()) {
    const current = page.node.Resources();
    expect(current?.toString()).toBe(before);
    expect(current?.lookup(PDFName.XObject, PDFDict).keys()).toEqual(names);
  }
});

it("keeps a logo drawn through a Form when inserting or deleting a page", async () => {
  const doc = await PDFDocument.create();
  const first = doc.addPage();
  const second = doc.addPage();
  const logo = await doc.embedPng(signaturePng);
  const form = doc.context.flateStream("/Image-1 Do", { Subtype: "Form", BBox: [0, 0, 20, 20] });
  const shared = doc.context.register(
    doc.context.obj({ XObject: { "Image-1": logo.ref, Logo: doc.context.register(form) } }),
  );
  first.node.set(PDFName.Resources, shared);
  second.node.set(PDFName.Resources, shared);
  first.node.set(PDFName.Contents, doc.context.register(doc.context.flateStream("/Logo Do")));
  second.node.set(PDFName.Contents, doc.context.register(doc.context.flateStream("/Image-1 Do")));
  const src = await PDFDocument.load(await doc.save());
  const inserted: EditorDoc["pages"] = [
    ...identity,
    { id: "p1", source: { kind: "original", index: 1 }, rotation: 0 },
    { id: "blank", source: { kind: "blank", width: 400, height: 400 }, rotation: 0 },
  ];
  for (const pages of [inserted, identity]) {
    const out = await buildFinalDocument(src, pages, new Map());
    const objects = out.getPage(0).node.Resources()?.lookup(PDFName.XObject, PDFDict);
    expect(objects?.lookup(PDFName.of("Image-1"))).toBeInstanceOf(PDFRawStream);
  }
});

it("reads image operators across streams and ignores names in comments and strings", async () => {
  const doc = await PDFDocument.create();
  const logo = await doc.embedPng(signaturePng);
  const deleted = await doc.embedPng(signaturePng);
  const unused = await doc.embedPng(signaturePng);
  const first = doc.addPage();
  const second = doc.addPage();
  const shared = doc.context.register(
    doc.context.obj({
      XObject: { "Image-1": deleted.ref, "Image-10": logo.ref, "Image-2": unused.ref },
    }),
  );
  for (const page of [first, second]) page.node.set(PDFName.Resources, shared);
  second.node.set(PDFName.Contents, doc.context.register(doc.context.flateStream("/Image-1 Do")));
  const streams = ["% /Image-1 Do\nBT (/Image-1 Do) Tj ET\n/Image#2D10 ", "Do\n"];
  first.node.set(
    PDFName.Contents,
    doc.context.obj(streams.map((text) => doc.context.register(doc.context.flateStream(text)))),
  );
  const src = await PDFDocument.load(await doc.save());
  const out = await buildFinalDocument(src, identity, new Map());
  const objects = out.getPage(0).node.Resources()?.lookup(PDFName.XObject, PDFDict);
  expect(objects?.keys()).toEqual([PDFName.of("Image-10"), PDFName.of("Image-2")]);
});

it("keeps shared logos when a retained stream uses the abbreviated Fl filter", async () => {
  const doc = await PDFDocument.create();
  const logo = await doc.embedPng(signaturePng);
  const first = doc.addPage();
  const second = doc.addPage();
  const resources = () =>
    doc.context.register(doc.context.obj({ XObject: { "Image-1": logo.ref } }));
  const shared = resources();
  first.node.set(PDFName.Resources, shared);
  const content = doc.context.flateStream("/Image-1 Do");
  content.dict.set(PDFName.of("Filter"), PDFName.of("Fl"));
  first.node.set(PDFName.Contents, doc.context.register(content));
  second.node.set(PDFName.Contents, doc.context.register(doc.context.flateStream("/Image-1 Do")));
  for (const ref of [resources(), shared]) {
    second.node.set(PDFName.Resources, ref);
    const src = await PDFDocument.load(await doc.save());
    const out = await buildFinalDocument(src, identity, new Map());
    expect(out.getPageCount()).toBe(1);
    const objects = out.getPage(0).node.Resources()?.lookup(PDFName.XObject, PDFDict);
    expect(objects?.lookup(PDFName.of("Image-1"))).toBeInstanceOf(PDFRawStream);
  }
});

it("keeps a signature out of shared resources after its page is deleted", async () => {
  const source = await PDFDocument.load(await twoPageSizedPdf());
  const shared = source.context.register(source.context.obj({ XObject: {} }));
  for (const page of source.getPages()) page.node.set(PDFName.of("Resources"), shared);
  const signed = await exportPdf({
    originalBytes: await source.save(),
    doc: {
      pages: [...identity, { id: "p1", source: { kind: "original", index: 1 }, rotation: 0 }],
      form: {},
      annotations: [
        {
          type: "signature",
          id: "s",
          page: 1,
          x: 50,
          y: 50,
          w: 80,
          h: 40,
          rotation: 0,
          mime: "image/png",
          bytes: signaturePng,
        },
      ],
    },
  });
  const images = async (bytes: Uint8Array) =>
    (await PDFDocument.load(bytes)).context
      .enumerateIndirectObjects()
      .filter(
        ([, object]) =>
          object instanceof PDFRawStream &&
          object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"),
      );
  expect((await images(signed)).length).toBeGreaterThan(0);
  const out = await exportPdf({
    originalBytes: signed,
    doc: { pages: identity, annotations: [], form: {} },
  });
  expect(await images(out)).toHaveLength(0);
});

it("resolves numeric Dest and GoTo indexes before reordering", async () => {
  const source = await PDFDocument.create();
  const first = source.addPage();
  source.addPage();
  source.addPage();
  for (const target of [{ Dest: [2, "Fit"] }, { A: { S: "GoTo", D: [2, "Fit"] } }]) {
    first.node.addAnnot(
      source.context.register(
        source.context.obj({
          Type: "Annot",
          Subtype: "Link",
          Rect: [10, 10, 40, 40],
          ...target,
        }),
      ),
    );
  }
  const out = await exportPdf({
    originalBytes: await source.save(),
    doc: {
      pages: [0, 2, 1].map((index) => ({
        id: String(index),
        source: { kind: "original", index },
        rotation: 0,
      })),
      form: {},
      annotations: [],
    },
  });
  const doc = await PDFDocument.load(out);
  const links = doc.getPage(0).node.Annots();
  const dest = links?.lookup(0, PDFDict).lookup(PDFName.of("Dest"), PDFArray);
  const action = links?.lookup(1, PDFDict).lookup(PDFName.of("A"), PDFDict);
  for (const target of [dest, action?.lookup(PDFName.of("D"), PDFArray)]) {
    expect(target?.asArray().map(String)).toEqual([doc.getPage(1).ref.toString(), "/Fit"]);
  }
});

it("keeps explicit GoTo links within their source document on merge", async () => {
  const source = await PDFDocument.create();
  const first = source.addPage();
  const second = source.addPage();
  const link = source.context.obj({
    Type: "Annot",
    Subtype: "Link",
    Rect: [10, 10, 40, 40],
    A: { S: "GoTo", D: [second.ref, "XYZ", 5, 6, 1] },
  });
  first.node.addAnnot(source.context.register(link));
  const bytes = await source.save();
  const out = await exportPdf({
    originalBytes: bytes,
    importedBytes: new Map([["extra", bytes]]),
    doc: {
      pages: [
        ...identity,
        { id: "i1", source: { kind: "imported", docId: "extra", index: 1 }, rotation: 0 },
        { id: "i0", source: { kind: "imported", docId: "extra", index: 0 }, rotation: 0 },
        { id: "p1", source: { kind: "original", index: 1 }, rotation: 0 },
      ],
      form: {},
      annotations: [],
    },
  });
  const doc = await PDFDocument.load(out);
  for (const [from, to] of [
    [0, 3],
    [2, 1],
  ] as const) {
    const action = doc
      .getPage(from)
      .node.Annots()
      ?.lookup(0, PDFDict)
      .lookup(PDFName.of("A"), PDFDict);
    const dest = action?.lookup(PDFName.of("D"), PDFArray);
    expect(dest?.asArray().map(String)).toEqual([
      doc.getPage(to).ref.toString(),
      "/XYZ",
      "5",
      "6",
      "1",
    ]);
  }
});
