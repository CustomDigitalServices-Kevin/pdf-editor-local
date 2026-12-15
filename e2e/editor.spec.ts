import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import {
  PDFDocument,
  PDFDict,
  PDFName,
  PDFString,
  PDFArray,
  PDFRawStream,
  StandardFonts,
  degrees,
  decodePDFRawStream,
  rgb,
} from "@cantoo/pdf-lib";
import { readFileSync } from "node:fs";

/** BaseFont names of every font resource on every page. */
function baseFonts(doc: PDFDocument): string[] {
  const names: string[] = [];
  for (const page of doc.getPages()) {
    const fonts = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
    if (!fonts) continue;
    for (const [, ref] of fonts.entries()) {
      const base = doc.context.lookupMaybe(ref, PDFDict)?.get(PDFName.of("BaseFont"));
      if (base) names.push(base.toString());
    }
  }
  return names;
}

/** Decoded content streams of the first page, concatenated. */
function firstPageContent(doc: PDFDocument): string {
  const page = doc.getPages()[0];
  if (!page) return "";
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

// A "paper form" fixture (500 x 700): a Helvetica label followed by a dotted
// zone, and a bold red Times title further down. Positions are in PDF points
// (y up); the tests convert to view pixels through the overlay's scale.
const FORM = {
  label: "Nom : ",
  dots: "..........",
  labelX: 50,
  labelY: 600,
  labelSize: 14,
  titleX: 50,
  titleY: 500,
  titleSize: 18,
};
async function makeFormFixture(): Promise<{
  bytes: Uint8Array;
  labelWidth: number;
  lineWidth: number;
}> {
  const d = await PDFDocument.create();
  const page = d.addPage([500, 700]);
  const helv = await d.embedFont(StandardFonts.Helvetica);
  const timesBold = await d.embedFont(StandardFonts.TimesRomanBold);
  page.drawText(FORM.label + FORM.dots, {
    x: FORM.labelX,
    y: FORM.labelY,
    size: FORM.labelSize,
    font: helv,
  });
  page.drawText("Titre", {
    x: FORM.titleX,
    y: FORM.titleY,
    size: FORM.titleSize,
    font: timesBold,
    color: rgb(0.8, 0.1, 0.1),
  });
  return {
    bytes: await d.save(),
    labelWidth: helv.widthOfTextAtSize(FORM.label, FORM.labelSize),
    lineWidth: helv.widthOfTextAtSize(FORM.label + FORM.dots, FORM.labelSize),
  };
}

async function loadFormFixture(
  page: Page,
): Promise<{ scale: number; labelWidth: number; lineWidth: number }> {
  const fx = await makeFormFixture();
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({
    name: "form.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(fx.bytes),
  });
  const overlay = page.getByTestId("overlay-0");
  await expect(overlay).toHaveAttribute("data-probe", "ready");
  const box = await overlay.boundingBox();
  if (!box) throw new Error("overlay not laid out");
  return { scale: box.width / 500, labelWidth: fx.labelWidth, lineWidth: fx.lineWidth };
}

// A two-page fixture with distinct sizes so page operations are observable.
async function makeFixture(): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  d.addPage([500, 700]);
  d.addPage([400, 600]);
  return d.save();
}

function linkUris(doc: PDFDocument): string[] {
  const uris: string[] = [];
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const dict = annots.lookup(i, PDFDict);
      if (dict.get(PDFName.of("Subtype"))?.toString() !== "/Link") continue;
      const action = dict.lookupMaybe(PDFName.of("A"), PDFDict);
      const uri = action?.lookupMaybe(PDFName.of("URI"), PDFString);
      if (uri) uris.push(uri.decodeText());
    }
  }
  return uris;
}

async function loadFixture(page: Page): Promise<void> {
  const bytes = await makeFixture();
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({
    name: "sample.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
  await expect(page.getByTestId("overlay-0")).toBeVisible();
  // Wait until pdf.js has rendered (overlay gets a real size).
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="overlay-0"]');
    return !!el && el.getBoundingClientRect().width > 10;
  });
}

async function exportBytes(page: Page): Promise<Uint8Array> {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-btn").click(),
  ]);
  const path = await download.path();
  return new Uint8Array(readFileSync(path));
}

test("loads a PDF and renders every page", async ({ page }) => {
  await loadFixture(page);
  await expect(page.getByTestId("overlay-0")).toBeVisible();
  await expect(page.getByTestId("overlay-1")).toBeVisible();
});

test("adds a text box, edits it inline, and exports a valid PDF", async ({ page }) => {
  await loadFixture(page);
  await page.getByTestId("tool-text").click();
  await page.getByTestId("overlay-0").click({ position: { x: 200, y: 180 } });
  // The new text box opens straight into inline editing (contentEditable focused).
  const editable = page.getByTestId("text-edit");
  await editable.waitFor();
  await editable.pressSequentially("E2E BONJOUR");
  await page.keyboard.press("Escape"); // commit
  const bytes = await exportBytes(page);
  const doc = await PDFDocument.load(bytes);
  expect(doc.getPageCount()).toBe(2);
});

test("places a link (click-to-place) and bakes its URI into the exported PDF", async ({ page }) => {
  await loadFixture(page);
  await page.getByTestId("tool-link").click();
  await page.getByTestId("overlay-0").click({ position: { x: 80, y: 80 } });
  await page.getByTestId("link-target").fill("https://custom-digital-services.com/edited");

  const bytes = await exportBytes(page);
  const doc = await PDFDocument.load(bytes);
  expect(linkUris(doc)).toContain("https://custom-digital-services.com/edited");
});

test("deletes a page and exports fewer pages", async ({ page }) => {
  await loadFixture(page);
  await page.getByTestId("del-page-1").click();
  const bytes = await exportBytes(page);
  const doc = await PDFDocument.load(bytes);
  expect(doc.getPageCount()).toBe(1);
});

test("removes the old shared signature stream when deleting its only page", async ({ page }) => {
  const source = await PDFDocument.create();
  const shared = source.context.register(source.context.obj({ XObject: {} }));
  const first = source.addPage();
  const second = source.addPage();
  for (const p of [first, second]) p.node.set(PDFName.of("Resources"), shared);
  // Earlier versions wrote the signature directly into the shared dictionary.
  const signature = await source.embedPng(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  );
  second.drawImage(signature, { x: 30, y: 120, width: 120, height: 40 });
  const buffer = Buffer.from(await source.save());
  expect(imageStreams(await PDFDocument.load(buffer)).length).toBeGreaterThan(0);
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({
    name: "shared.pdf",
    mimeType: "application/pdf",
    buffer,
  });
  await page.getByTestId("del-page-1").click();
  const out = await PDFDocument.load(await exportBytes(page));
  expect(out.getPageCount()).toBe(1);
  expect(imageStreams(out)).toHaveLength(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

function imageStreams(doc: PDFDocument) {
  return doc.context
    .enumerateIndirectObjects()
    .filter(
      ([, object]) =>
        object instanceof PDFRawStream &&
        object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"),
    );
}

test("merges another PDF and exports the combined page count", async ({ page }) => {
  await loadFixture(page); // fixture = 2 pages
  const extra = await makeFixture(); // + 2 pages
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByTestId("merge-pdf").click(),
  ]);
  await chooser.setFiles({
    name: "extra.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(extra),
  });
  // wait until the 4th page overlay appears
  await expect(page.getByTestId("overlay-3")).toBeVisible();
  const bytes = await exportBytes(page);
  const doc = await PDFDocument.load(bytes);
  expect(doc.getPageCount()).toBe(4);
});

test("Backspace edits the text; Delete removes the selected box; Backspace never does", async ({
  page,
}) => {
  await loadFixture(page);
  await page.getByTestId("tool-text").click();
  await page.getByTestId("overlay-0").click({ position: { x: 200, y: 180 } });
  const editable = page.getByTestId("text-edit");
  await editable.waitFor();
  await editable.pressSequentially("ABC");
  await page.keyboard.press("Backspace");
  await expect(editable).toHaveText("AB");
  const boxes = page.locator("[data-annot]");
  await expect(boxes).toHaveCount(1);
  await page.keyboard.press("Escape"); // commit
  await expect(boxes).toHaveText("AB");
  // Backspace outside editing is a no-op on the (still selected) element.
  await page.keyboard.press("Backspace");
  await expect(boxes).toHaveCount(1);
  // Delete removes it.
  await page.keyboard.press("Delete");
  await expect(boxes).toHaveCount(0);
});

test("handwriting font: picked in the gallery, embedded in the export, sticky for the next box", async ({
  page,
}) => {
  await loadFixture(page);
  await page.getByTestId("tool-text").click();
  await page.getByTestId("overlay-0").click({ position: { x: 200, y: 180 } });
  const editable = page.getByTestId("text-edit");
  await editable.waitFor();
  await editable.pressSequentially("Kévin, à bientôt");
  await page.keyboard.press("Escape");
  await page.getByTestId("handwriting-toggle").check();
  await page.getByTestId("font-Sacramento").click();
  await expect(page.getByTestId("font-Sacramento")).toHaveAttribute("aria-selected", "true");
  // The face is registered on screen once its TTF is fetched (CSP: self).
  await page.waitForFunction(() =>
    Array.from(document.fonts).some((f) => f.family === "Sacramento" && f.status === "loaded"),
  );
  const bytes = await exportBytes(page);
  const doc = await PDFDocument.load(bytes);
  expect(baseFonts(doc)).toContain("/Sacramento");
  // Session preference: the next text box starts handwritten.
  await page.getByTestId("tool-text").click();
  await page.getByTestId("overlay-0").click({ position: { x: 200, y: 320 } });
  await page.getByTestId("text-edit").waitFor();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-annot]")).toHaveCount(2);
  await expect(page.getByTestId("handwriting-toggle")).toBeChecked();
  await expect(page.getByTestId("font-Sacramento")).toHaveAttribute("aria-selected", "true");
});

test("dotted zone: the text box snaps onto the dots, hides them and exports the typed text", async ({
  page,
}) => {
  const { scale, labelWidth, lineWidth } = await loadFormFixture(page);
  await page.getByTestId("tool-text").click();
  const baselineView = 700 - FORM.labelY; // view space is y-down
  const dotsMidX = FORM.labelX + labelWidth + (lineWidth - labelWidth) / 2;
  await page
    .getByTestId("overlay-0")
    .click({ position: { x: dotsMidX * scale, y: (baselineView - 4) * scale } });
  const editable = page.getByTestId("text-edit");
  await editable.waitFor();
  const box = page.locator("[data-annot]");
  await expect(box).toHaveCount(1);
  const overlay = await page.getByTestId("overlay-0").boundingBox();
  const b = await box.boundingBox();
  if (!overlay || !b) throw new Error("boxes not laid out");
  const left = (b.x - overlay.x) / scale;
  const right = (b.x + b.width - overlay.x) / scale;
  // Starts where the dots start (after the label), ends where the line ends.
  expect(left).toBeGreaterThan(FORM.labelX + labelWidth - 5);
  expect(left).toBeLessThan(FORM.labelX + labelWidth + 8);
  expect(Math.abs(right - (FORM.labelX + lineWidth))).toBeLessThan(8);
  await expect(page.getByTestId("text-background")).toBeChecked();
  // Style copied from the label next to the dots.
  await expect(page.getByTestId("font-select")).toHaveValue("Helvetica");
  await expect(page.getByTestId("font-size")).toHaveValue(String(FORM.labelSize));
  await editable.pressSequentially("Kevin");
  await page.keyboard.press("Escape");
  const doc = await PDFDocument.load(await exportBytes(page));
  const content = firstPageContent(doc);
  expect(content).toContain("1 1 1 rg"); // white fill under the text
  expect(content.toUpperCase()).toContain("4B6576696E"); // "Kevin", hex-encoded
});

test("style detection: a box placed near a bold red Times title copies font, size and colour", async ({
  page,
}) => {
  const { scale } = await loadFormFixture(page);
  await page.getByTestId("tool-text").click();
  const baselineView = 700 - FORM.titleY;
  await page
    .getByTestId("overlay-0")
    .click({ position: { x: (FORM.titleX + 70) * scale, y: (baselineView - 6) * scale } });
  await page.getByTestId("text-edit").waitFor();
  await expect(page.getByTestId("font-select")).toHaveValue("Times-Bold");
  await expect(page.getByTestId("font-size")).toHaveValue(String(FORM.titleSize));
  const hex = await page.locator(".el-fields input[type=color]").first().inputValue();
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  expect(r).toBeGreaterThan(150);
  expect(g).toBeLessThan(90);
});

async function place(page: Page, tool: string) {
  await page.getByTestId(`tool-${tool}`).click();
  await page.getByTestId("overlay-0").click({ position: { x: 200, y: 180 } });
}

async function internalLink(page: Page) {
  await loadFixture(page);
  await place(page, "link");
  await page.locator(".el-fields select").selectOption("page");
  const target = page.locator(".el-fields input[type=number]");
  await target.fill("2");
  return target;
}

test("internal links follow the chosen page when pages move", async ({ page }) => {
  await internalLink(page);
  await page.locator(".thumb").nth(1).locator(".thumb-act").nth(1).click();
  const pdf = await PDFDocument.load(await exportBytes(page));
  const link = pdf.getPage(1).node.Annots()?.lookup(0, PDFDict);
  const dest = link?.lookup(PDFName.of("Dest"), PDFArray);
  expect(dest?.get(0).toString()).toBe(pdf.getPage(0).ref.toString());
  expect(pdf.getPage(0).getWidth()).toBe(400);
});

test("export reports and omits deleted link destinations", async ({ page }) => {
  await internalLink(page);
  await page.getByTestId("del-page-1").click();
  await page.getByTestId("insert-blank").click();
  const pdf = await PDFDocument.load(await exportBytes(page));
  expect(pdf.getPage(0).node.Annots()?.size() ?? 0).toBe(0);
  await expect(page.getByRole("alert")).toContainText(/link|lien/i);
});

test("internal page input clamps to whole pages", async ({ page }) => {
  const target = await internalLink(page);
  for (const [value, expected] of [
    ["99", "2"],
    ["1.5", "1"],
    ["0", "1"],
  ] as const) {
    await target.fill(value);
    await target.blur();
    await expect(target).toHaveValue(expected);
  }
  expect((await PDFDocument.load(await exportBytes(page))).getPageCount()).toBe(2);
});

async function mergeFile(page: Page, buffer: Uint8Array) {
  const pending = page.waitForEvent("filechooser");
  await page.getByTestId("merge-pdf").click();
  const chooser = await pending;
  await chooser.setFiles({
    name: "extra.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(buffer),
  });
}

test("merge preserves intrinsic rotation in preview and export", async ({ page }) => {
  await loadFixture(page);
  const extra = await PDFDocument.create();
  extra.addPage([300, 500]).setRotation(degrees(90));
  await mergeFile(page, await extra.save());
  await expect(page.getByTestId("overlay-2")).toBeVisible();
  const preview = await page.getByTestId("overlay-2").boundingBox();
  if (!preview) throw new Error("Missing imported page");
  expect(preview.width).toBeGreaterThan(preview.height);
  const pdf = await PDFDocument.load(await exportBytes(page));
  expect(pdf.getPage(2).getRotation().angle).toBe(90);
  await expect(page.getByTestId("thumb-2")).toContainText("90°");
});

test("text grows while typing and preserves hard and soft breaks", async ({ page }) => {
  await loadFixture(page);
  await place(page, "text");
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  const box = page.locator("[data-annot]");
  const height = () => box.evaluate((el) => el.clientHeight);
  const before = await height();
  await edit.fill("W".repeat(80));
  await edit.press("End");
  await edit.press("Enter");
  await page.keyboard.insertText("end");
  expect(await height()).toBeGreaterThan(before * 2);
  await edit.press("Escape");
  await expect(page.getByTestId("text-input")).toHaveValue("W".repeat(80) + "\nend");
  const content = firstPageContent(await PDFDocument.load(await exportBytes(page)));
  const lines = [...content.matchAll(/<([\dA-F]+)> Tj/gi)].map((m) =>
    Buffer.from(m[1] ?? "", "hex").toString(),
  );
  expect(lines.at(-1)).toBe("end");
  expect(lines.join("")).toBe("W".repeat(80) + "end");
  expect(lines.length).toBeGreaterThan(3);
});

test("a later line is above a whiteout in the preview", async ({ page }) => {
  await loadFixture(page);
  await place(page, "whiteout");
  await page.getByTestId("tool-line").click();
  const bounds = await page.getByTestId("overlay-0").boundingBox();
  if (!bounds) throw new Error("Missing page");
  const { x, y } = bounds;
  await page.mouse.move(x + 110, y + 180);
  await page.mouse.down();
  await page.mouse.move(x + 290, y + 180);
  await page.mouse.up();
  const top = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.localName, {
    x: x + 200,
    y: y + 180,
  });
  expect(top).toBe("line");
});

test("rotating a text box turns the preview around its center", async ({ page }) => {
  await loadFixture(page);
  await place(page, "text");
  await expect(page.getByTestId("text-edit")).toBeFocused();
  await page.getByTestId("text-edit").press("Escape");
  const box = page.locator("[data-annot]");
  const before = await box.boundingBox();
  await page.locator(".el-fields input[step='90']").fill("90");
  const after = await box.boundingBox();
  if (!before || !after) throw new Error("Missing text box");
  expect(after.width).toBeCloseTo(before.height, 1);
  expect(after.height).toBeCloseTo(before.width, 1);
  expect(after.x + after.width / 2).toBeCloseTo(before.x + before.width / 2, 1);
});

test("new file asks only when annotations or page changes would be lost", async ({ page }) => {
  await loadFixture(page);
  const reset = page.getByRole("button", { name: /New file|Nouveau fichier/i });
  const prompts: string[] = [];
  page.on("dialog", async (dialog) => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  });
  await reset.click();
  await expect(page.getByTestId("choose-pdf")).toBeVisible();
  expect(prompts).toHaveLength(0);
  await loadFixture(page);
  await place(page, "rect");
  await reset.click();
  expect(prompts).toHaveLength(1);
  await expect(page.locator("[data-annot]")).toHaveCount(1);
  await page.keyboard.press("Delete");
  await page.getByTestId("rotate-0").click();
  await reset.click();
  expect(prompts).toHaveLength(2);
  await expect(page.getByTestId("thumb-0")).toContainText("90°");
});

test("a valid PDF with no MIME type opens by content", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({
    name: "sample",
    mimeType: "",
    buffer: Buffer.from(await makeFixture()),
  });
  await expect(page.getByTestId("overlay-0")).toBeVisible();
});

for (const locale of ["fr", "en"] as const) {
  test.describe(locale, () => {
    test.use({ locale });
    test("opening and merging report protected, damaged and non-PDF files", async ({ page }) => {
      const locked = await PDFDocument.create();
      locked.addPage();
      locked.encrypt({ userPassword: "example" });
      const invalid = [
        [Buffer.alloc(0), locale === "fr" ? /vide/ : /empty/],
        [Buffer.from("%PDF-1.7\ntruncated"), locale === "fr" ? /endommagé/ : /damaged/],
        [Buffer.from("plain text"), locale === "fr" ? /pas un PDF/ : /not a PDF/],
        [Buffer.from(await locked.save()), locale === "fr" ? /protégé/ : /protected/],
      ] as const;
      await page.goto("/");
      for (const [buffer, message] of invalid) {
        await page
          .getByTestId("file-input")
          .setInputFiles({ name: "bad.pdf", mimeType: "application/pdf", buffer });
        await expect(page.getByRole("alert")).toContainText(message);
      }
      await loadFixture(page);
      for (const [buffer, message] of invalid) {
        await mergeFile(page, buffer);
        await expect(page.getByRole("alert")).toContainText(message);
        await expect(page.locator(".thumb")).toHaveCount(2);
      }
    });
  });
}

test("export names missing characters without suggesting an unsuitable font", async ({ page }) => {
  await loadFixture(page);
  await place(page, "text");
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  await edit.fill("łőΩЖ🙂");
  await edit.press("Escape");
  await page.getByTestId("export-btn").click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText(/ł.*ő.*Ω.*Ж.*🙂/u);
  await expect(alert).not.toContainText(/handwrit|manuscrit/i);
  await page.getByTestId("text-input").fill("Ж");
  await page.getByTestId("export-btn").click();
  await expect(alert).toContainText("Marck Script");
});

test("mobile workspace fits the page and toggles all panels at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loadFixture(page);
  const overlay = await page.getByTestId("overlay-0").boundingBox();
  if (!overlay) throw new Error("Missing page");
  expect(overlay.width).toBeGreaterThan(300);
  expect(overlay.x).toBeGreaterThanOrEqual(0);
  expect(overlay.x + overlay.width).toBeLessThanOrEqual(390);
  for (const [id, panel] of [
    ["toolrail", ".toolrail"],
    ["pages-panel", ".pages-panel"],
    ["elements", ".props-empty"],
  ] as const) {
    const toggle = page.locator(`[aria-controls="${id}"]`);
    await expect(page.locator(panel)).toBeHidden();
    await toggle.click();
    await expect(page.locator(panel)).toBeVisible();
    await toggle.click();
    await expect(page.locator(panel)).toBeHidden();
  }
  for (const selector of [".app", ".workspace", ".canvas", ".topbar"]) {
    expect(await page.locator(selector).evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(390);
  }
});

test("a rotated blank page fits the mobile workspace in landscape", async ({ page }) => {
  await loadFixture(page);
  await page.getByTestId("insert-blank").click();
  await page.getByTestId("rotate-1").click();
  await page.setViewportSize({ width: 390, height: 844 });
  const blank = page.getByTestId("overlay-1");
  await expect
    .poll(() => blank.evaluate((el) => el.clientWidth / el.clientHeight))
    .toBeCloseTo(1.4, 1);
  await expect
    .poll(() => blank.evaluate((el) => el.getBoundingClientRect().right))
    .toBeLessThanOrEqual(390);
});

test("the page refits when the workspace narrows after opening", async ({ page }) => {
  await loadFixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() => page.getByTestId("overlay-0").evaluate((el) => el.getBoundingClientRect().right))
    .toBeLessThanOrEqual(390);
  await expect
    .poll(() => page.getByTestId("overlay-0").evaluate((el) => el.clientWidth))
    .toBeGreaterThan(300);
});

test("keyboard places, selects, moves and deletes an annotation", async ({ page }) => {
  await loadFixture(page);
  await page.getByTestId("tool-text").press("Enter");
  const overlay = page.getByTestId("overlay-0");
  await overlay.press("Enter");
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  await page.keyboard.insertText("Keyboard");
  await page.keyboard.press("Escape");
  await page.getByTestId("tool-select").press("Enter");
  const select = page.getByRole("button", { name: "Keyboard" });
  await select.press("Enter");
  const box = page.locator("[data-annot]");
  const left = () => box.evaluate((el) => el.getBoundingClientRect().left);
  const before = await left();
  await page.keyboard.press("ArrowRight");
  expect(await left()).toBeGreaterThan(before);
  await page.keyboard.press("Delete");
  await expect(box).toHaveCount(0);
});

test("tabbing to another page lets arrows scroll without moving the previous selection", async ({
  page,
}) => {
  await loadFixture(page);
  await place(page, "text");
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  await edit.fill("Contract");
  await edit.press("Escape");
  const box = page.locator("[data-annot]");
  const top = await box.evaluate((el) => el.style.top);
  await page.keyboard.press("Tab");
  const second = page.getByTestId("overlay-1");
  await expect(second).toBeFocused();
  await second.evaluate((el) => {
    el.scrollIntoView({ block: "end" });
  });
  const canvas = page.locator(".canvas");
  await canvas.evaluate((el) => {
    el.scrollTop -= 150;
  });
  const before = await canvas.evaluate((el) => el.scrollTop);
  await page.keyboard.press("ArrowDown");
  expect(await box.evaluate((el) => el.style.top)).toBe(top);
  await expect.poll(() => canvas.evaluate((el) => el.scrollTop)).toBeGreaterThan(before);
});

test("choosing another thumbnail releases the previous page selection", async ({ page }) => {
  await loadFixture(page);
  await place(page, "text");
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  await edit.fill("Contract");
  await edit.press("Escape");
  const box = page.locator("[data-annot]");
  const top = await box.evaluate((el) => el.style.top);
  await page.getByTestId("thumb-1").click();
  await page.keyboard.press("ArrowDown");
  expect(await box.evaluate((el) => el.style.top)).toBe(top);
  await expect(page.getByRole("button", { name: "Contract" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});

test("a tablet can drag a line vertically and cancel the gesture", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 980 });
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await loadFixture(page);
  const overlay = page.getByTestId("overlay-0");
  const tools = page.locator('[aria-controls="toolrail"]');
  await tools.click();
  await page.getByTestId("tool-line").click();
  await overlay.press("Enter");
  await tools.click();
  await page.getByTestId("tool-select").click();
  const line = overlay.locator(".vector-layer line").first();
  const { x, y } = await line.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  });
  const top = () => line.evaluate((el) => Number(el.getAttribute("y1")));
  const before = await top();
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (const dy of [20, 40, 60]) {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: y + dy }],
    });
  }
  await expect.poll(top).toBeCloseTo(before + 60, 0);
  await session.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
  await page.mouse.move(x, y + 100);
  expect(await top()).toBeCloseTo(before + 60, 0);
});

test("cancelling a signature stroke stops drawing", async ({ page }) => {
  await loadFixture(page);
  await page.getByTestId("tool-signature").click();
  const canvas = page.getByTestId("sign-canvas");
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("Missing signature canvas");
  const pixels = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());
  await page.mouse.move(bounds.x + 20, bounds.y + 20);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 50, bounds.y + 50);
  const before = await pixels();
  await canvas.dispatchEvent("pointercancel");
  await page.mouse.move(bounds.x + 120, bounds.y + 90);
  await page.mouse.up();
  expect(await pixels()).toBe(before);
});

test("signature traps Tab and restores focus on Escape", async ({ page }) => {
  await loadFixture(page);
  const trigger = page.getByTestId("tool-signature");
  await trigger.press("Enter");
  const dialog = page.getByRole("dialog");
  const clear = dialog.getByRole("button", { name: /Clear|Effacer/ });
  await expect(clear).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByTestId("sign-done")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(clear).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: /Cancel|Annuler/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("language switch translates page badges, alignment and document language", async ({
  page,
}) => {
  await loadFixture(page);
  const language = page.locator(".top-actions .btn-ghost").last();
  if ((await language.textContent()) === "EN") await language.click();
  await page.getByTestId("insert-blank").click();
  await mergeFile(page, await makeFixture());
  await expect(page.getByTestId("thumb-3")).toContainText("imported");
  await expect(page.getByTestId("thumb-1")).toContainText("blank");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await language.click();
  await place(page, "text");
  await expect(page.locator('.el-fields option[value="left"]')).toHaveText("Gauche");
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
});

test("mobile fit and link coordinates share the PDF user unit", async ({ page }) => {
  const source = await PDFDocument.create();
  const sheet = source.addPage([600, 800]);
  sheet.setCropBox(50, 100, 500, 600);
  sheet.node.set(PDFName.of("UserUnit"), source.context.obj(2));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({
    name: "scaled.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await source.save()),
  });
  const overlay = page.getByTestId("overlay-0");
  await expect(overlay).toHaveCSS("width", "350px");
  for (const offset of [35, 70]) {
    await page.locator('[aria-controls="toolrail"]').click();
    await page.getByTestId("tool-link").click();
    await overlay.click({ position: { x: offset, y: offset } });
  }
  const doc = await PDFDocument.load(await exportBytes(page));
  const links = doc.getPage(0).node.Annots();
  if (!links) throw new Error("Missing links");
  for (const [index, x, y] of [
    [0, 100, 650],
    [1, 150, 600],
  ] as const) {
    const box = links.lookup(index, PDFDict).lookup(PDFName.of("Rect"), PDFArray).asRectangle();
    expect(box.x + box.width / 2).toBeCloseTo(x);
    expect(box.y + box.height / 2).toBeCloseTo(y);
    expect(box.width).toBeCloseTo(80);
  }
});

test("warns before downloading when multiline text extends below the page", async ({ page }) => {
  await page.setViewportSize({ width: 1060, height: 800 });
  const source = await PDFDocument.create();
  source.addPage([400, 400]);
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({
    name: "square.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await source.save()),
  });
  const overlay = page.getByTestId("overlay-0");
  await expect(overlay).toHaveCSS("width", "400px");
  await page.getByTestId("tool-text").click();
  await overlay.click({ position: { x: 200, y: 380 } });
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  await edit.fill("un\ndeux\ntrois\nquatre\ncinq");
  await edit.press("Escape");
  const events: string[] = [];
  page.on("download", () => {
    events.push("download");
  });
  page.once("dialog", async (dialog) => {
    events.push(dialog.message());
    await dialog.dismiss();
  });
  await page.getByTestId("export-btn").click();
  await expect.poll(() => events.length).toBeGreaterThan(0);
  expect(events[0]).toMatch(/page 1/i);
  await expect(page.getByTestId("export-btn")).toBeEnabled();
  expect(events).not.toContain("download");
  await page.getByTestId("text-input").fill("un");
  expect((await PDFDocument.load(await exportBytes(page))).getPageCount()).toBe(1);
});

test("warns before downloading a clipped Helvetica capital accent", async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 950 });
  await loadFixture(page);
  await page.getByTestId("tool-text").click();
  await page.getByTestId("overlay-0").click({ position: { x: 200, y: 12 } });
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  await edit.fill("PAYÉ");
  await edit.press("Escape");
  await page.getByTestId("font-size").fill("48");
  const events: string[] = [];
  page.on("download", () => {
    events.push("download");
  });
  page.once("dialog", async (dialog) => {
    events.push(dialog.message());
    await dialog.dismiss();
  });
  await page.getByTestId("export-btn").click();
  await expect.poll(() => events.length).toBeGreaterThan(0);
  expect(events[0]).toMatch(/page 1/i);
  await expect(page.getByTestId("export-btn")).toBeEnabled();
  expect(events).not.toContain("download");
});

test("warns before downloading a right-aligned overhanging italic f", async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 950 });
  await loadFixture(page);
  await page.getByTestId("tool-text").click();
  await page.getByTestId("overlay-0").click({ position: { x: 389, y: 200 } });
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  await edit.fill("Justificatif");
  await edit.press("Escape");
  await page.getByTestId("font-select").selectOption("Helvetica-Oblique");
  await page.getByTestId("font-size").fill("48");
  await page.locator('.el-fields select:has(option[value="right"])').selectOption("right");
  const events: string[] = [];
  page.on("download", () => {
    events.push("download");
  });
  page.once("dialog", async (dialog) => {
    events.push(dialog.message());
    await dialog.dismiss();
  });
  await page.getByTestId("export-btn").click();
  await expect.poll(() => events.length).toBeGreaterThan(0);
  expect(events[0]).toMatch(/page 1/i);
  await expect(page.getByTestId("export-btn")).toBeEnabled();
  expect(events).not.toContain("download");
});

test("names the narrow no-break space in both languages", async ({ page }) => {
  await loadFixture(page);
  await place(page, "text");
  const edit = page.getByTestId("text-edit");
  await expect(edit).toBeFocused();
  await edit.fill("1\u202f234");
  await edit.press("Escape");
  await page.getByTestId("export-btn").click();
  const language = page.locator(".top-actions .btn-ghost").last();
  if ((await language.textContent()) === "FR") await language.click();
  await expect(page.getByRole("alert")).toContainText("espace fine insécable (U+202F)");
  await language.click();
  await expect(page.getByRole("alert")).toContainText("narrow no-break space (U+202F)");
});

async function placeExifJpeg(page: Page, orientation: 1 | 6) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 80;
    canvas.height = 40;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Missing canvas");
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 40, 40);
    ctx.fillStyle = "blue";
    ctx.fillRect(40, 0, 40, 40);
    return canvas.toDataURL("image/jpeg").split(",")[1];
  });
  if (!data) throw new Error("Missing JPEG");
  const jpeg = Buffer.from(data, "base64");
  const exif = Buffer.from(
    "ffe100224578696600004d4d002a00000008000101120003000000010006000000000000",
    "hex",
  );
  exif.writeUInt16BE(orientation, 28);
  const buffer = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
  const pending = page.waitForEvent("filechooser");
  await page.getByTestId("tool-image").click();
  await (
    await pending
  ).setFiles({
    name: "portrait.jpg",
    mimeType: "image/jpeg",
    buffer,
  });
  const overlay = page.getByTestId("overlay-0");
  await overlay.locator(".ghost").waitFor({ state: "attached" });
  await overlay.click({ position: { x: 250, y: 200 } });
  return buffer;
}

test("embeds an EXIF 1 JPEG byte for byte", async ({ page }) => {
  await loadFixture(page);
  const jpeg = await placeExifJpeg(page, 1);
  const doc = await PDFDocument.load(await exportBytes(page));
  const image = imageStreams(doc)[0]?.[1];
  if (!(image instanceof PDFRawStream)) throw new Error("Missing embedded image");
  expect(Buffer.from(image.getContents())).toEqual(jpeg);
});

test("exports an EXIF 6 JPEG upright on a rotated page", async ({ page }) => {
  await loadFixture(page);
  await page.getByTestId("rotate-0").click();
  await placeExifJpeg(page, 6);
  const overlay = page.getByTestId("overlay-0");
  const preview = await overlay.locator("[data-annot]").boundingBox();
  if (!preview) throw new Error("Missing image");
  expect(preview.height / preview.width).toBeCloseTo(2, 2);
  const doc = await PDFDocument.load(await exportBytes(page));
  expect(doc.getPage(0).getRotation().angle).toBe(90);
  const image = doc.context
    .enumerateIndirectObjects()
    .map(([, object]) => object)
    .find(
      (object) =>
        object instanceof PDFRawStream &&
        object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"),
    );
  if (!(image instanceof PDFRawStream)) throw new Error("Missing embedded image");
  expect(image.dict.get(PDFName.of("Width"))?.toString()).toBe("40");
  expect(image.dict.get(PDFName.of("Height"))?.toString()).toBe("80");
  const red = await page.evaluate(
    async (bytes) => {
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }),
      );
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Missing canvas");
      ctx.drawImage(bitmap, 0, 0);
      return [ctx.getImageData(20, 10, 1, 1).data[0], ctx.getImageData(20, 70, 1, 1).data[0]];
    },
    [...image.getContents()],
  );
  expect(red[0]).toBeGreaterThan(200);
  expect(red[1]).toBeLessThan(50);
});

async function pickImage(page: Page) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 300;
    canvas.height = 200;
    return canvas.toDataURL().split(",")[1];
  });
  if (!data) throw new Error("Missing PNG");
  const pending = page.waitForEvent("filechooser");
  await page.getByTestId("tool-image").click();
  const chooser = await pending;
  await chooser.setFiles({
    name: "image.png",
    mimeType: "image/png",
    buffer: Buffer.from(data, "base64"),
  });
  const overlay = page.getByTestId("overlay-0");
  await overlay.locator(".ghost").waitFor({ state: "attached" });
  return overlay;
}

test("a one-pixel resize of a turned image keeps the opposite corner fixed", async ({ page }) => {
  await loadFixture(page);
  const overlay = await pickImage(page);
  await overlay.click({ position: { x: 250, y: 200 } });
  await page.locator(".el-fields input[step='90']").fill("90");
  const image = overlay.locator("[data-annot]");
  const before = await image.boundingBox();
  const handle = await overlay.locator("[data-resize]").boundingBox();
  if (!before || !handle) throw new Error("Missing image or handle");
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 1, y);
  await page.mouse.up();
  const after = await image.boundingBox();
  if (!after) throw new Error("Missing resized image");
  expect(after.x).toBeCloseTo(before.x + 1, 1);
  expect(after.width).toBeCloseTo(before.width - 1, 1);
  expect(after.y).toBeCloseTo(before.y, 1);
  expect(after.height).toBeCloseTo(before.height, 1);
});

test("the busy label distinguishes merging from exporting", async ({ page }) => {
  await loadFixture(page);
  const button = page.getByTestId("export-btn");
  await button.evaluate((el) => {
    const observer = new MutationObserver(() => {
      if (el.hasAttribute("disabled")) {
        el.setAttribute("data-observed-label", el.textContent);
        observer.disconnect();
      }
    });
    observer.observe(el, { attributes: true, attributeFilter: ["disabled"] });
  });
  await mergeFile(page, await makeFixture());
  await expect(page.getByTestId("overlay-3")).toBeVisible();
  await expect(button).toHaveAttribute("data-observed-label", /Merging|Fusion/);
  await expect(button).toBeEnabled();
});

async function dragHandle(page: Page, dx: number, dy: number) {
  const handle = await page.locator("[data-resize]").boundingBox();
  if (!handle) throw new Error("Missing resize handle");
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy);
  await page.mouse.up();
}

test("resizing directly from inline editing preserves the typed text", async ({ page }) => {
  await loadFixture(page);
  await place(page, "text");
  const editor = page.getByTestId("text-edit");
  await expect(editor).toBeFocused();
  await editor.fill("Contrat");
  const box = page.locator("[data-annot]");
  const before = await box.boundingBox();
  await dragHandle(page, 25, 0);
  await expect(box.locator("text")).toHaveText("Contrat");
  expect((await box.boundingBox())?.width).toBeCloseTo((before?.width ?? 0) + 25, 1);
  const doc = await PDFDocument.load(await exportBytes(page));
  expect(firstPageContent(doc)).toContain(Buffer.from("Contrat").toString("hex").toUpperCase());
});

test("rotated text keeps its opposite corner when resizing adds a line", async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await loadFixture(page);
  await place(page, "text");
  const editor = page.getByTestId("text-edit");
  await expect(editor).toBeFocused();
  await editor.fill("AAAAAAAAAAA");
  await editor.press("Escape");
  await page.getByTestId("font-select").selectOption("Courier");
  await page.getByTestId("font-size").fill("33");
  await page.locator(".el-fields input[step='90']").fill("90");
  const box = page.locator("[data-annot]");
  await expect(box.locator("text")).toHaveCount(1);
  const before = await box.boundingBox();
  await dragHandle(page, 0, -3);
  await expect(box.locator("text")).toHaveCount(2);
  const after = await box.boundingBox();
  if (!before || !after) throw new Error("Missing text box");
  expect(after.x + after.width).toBeCloseTo(before.x + before.width, 1);
  expect(after.y).toBeCloseTo(before.y, 1);
});

test("turning the page carries an existing image with its content", async ({ page }) => {
  await page.setViewportSize({ width: 1060, height: 950 });
  const source = await PDFDocument.create();
  source.addPage([400, 700]);
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({
    name: "portrait.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await source.save()),
  });
  const overlay = await pickImage(page);
  await overlay.click({ position: { x: 200, y: 600 } });
  await page.getByTestId("rotate-0").click();
  await expect(overlay).toHaveCSS("height", "228px");
  const frame = await overlay.boundingBox();
  const image = await overlay.locator("[data-annot]").boundingBox();
  if (!frame || !image) throw new Error("Missing rotated image");
  const scale = frame.width / 700;
  expect((image.x + image.width / 2 - frame.x) / scale).toBeCloseTo(100, 1);
  expect((image.y + image.height / 2 - frame.y) / scale).toBeCloseTo(200, 1);
  expect(image.width / scale).toBeCloseTo(120, 1);
  const doc = await PDFDocument.load(await exportBytes(page));
  expect(doc.getPage(0).getRotation().angle).toBe(90);
  expect(firstPageContent(doc)).toContain("1 0 0 1 110 40 cm");
});

test("the handwriting gallery has a localized accessible name", async ({ page }) => {
  await loadFixture(page);
  await place(page, "text");
  await expect(page.getByTestId("text-edit")).toBeFocused();
  await page.getByTestId("text-edit").press("Escape");
  await page.getByTestId("handwriting-toggle").check();
  const language = page.locator(".top-actions .btn-ghost").last();
  if ((await language.textContent()) === "FR") await language.click();
  await expect(page.getByRole("listbox")).toHaveAccessibleName("Style d’écriture");
  await language.click();
  await expect(page.getByRole("listbox")).toHaveAccessibleName("Handwriting style");
});

test("drawing instructions explain the drag gesture in both languages", async ({ page }) => {
  await loadFixture(page);
  await page.getByTestId("tool-ink").click();
  const language = page.locator(".top-actions .btn-ghost").last();
  if ((await language.textContent()) === "FR") await language.click();
  await expect(page.locator("#elements")).toContainText("faites glisser");
  await language.click();
  await expect(page.locator("#elements")).toContainText("drag");
});

test("pages and annotations work without crypto.randomUUID", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(crypto, "randomUUID", { value: undefined }));
  await loadFixture(page);
  await place(page, "rect");
  await page.getByTestId("tool-ellipse").click();
  await page.getByTestId("overlay-0").click({ position: { x: 200, y: 380 } });
  await expect(page.locator("[data-annot]")).toHaveCount(2);
  await page.getByTestId("insert-blank").click();
  await mergeFile(page, await makeFixture());
  await expect(page.getByTestId("overlay-4")).toBeVisible();
  expect((await PDFDocument.load(await exportBytes(page))).getPageCount()).toBe(5);
});

test("keeps a manually selected zoom after resizing the window", async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await loadFixture(page);
  const zoom = page.locator(".zoom-val");
  await expect(zoom).toHaveText("100%");
  await page.getByRole("button", { name: /Agrandir|Zoom in/ }).click();
  await expect(zoom).toHaveText("115%");
  await page.setViewportSize({ width: 1060, height: 900 });
  await page.evaluate(
    () =>
      new Promise<number>((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(zoom).toHaveText("115%");
});

test("the last resize wins while a PDF frame is still rendering", async ({ page }) => {
  await loadFixture(page);
  const overlay = page.getByTestId("overlay-0");
  await expect(overlay).toHaveAttribute("data-probe", "ready");
  await page.evaluate(() => {
    const request = window.requestAnimationFrame.bind(window);
    const canvas = document.querySelector<HTMLCanvasElement>(".page-canvas");
    // Hold the intermediate PDF.js frame after it has claimed the canvas.
    window.requestAnimationFrame = (callback) => {
      if (innerWidth === 800 && canvas?.width === 760) {
        canvas.dataset.held = "true";
        const resume = () => {
          if (canvas.width === 760) request(resume);
          else request(() => request(callback));
        };
        return request(resume);
      }
      return request(callback);
    };
  });
  await page.setViewportSize({ width: 800, height: 900 });
  await page.waitForFunction(
    () => document.querySelector(".page-canvas[data-held]") !== null,
    undefined,
    { polling: 20 },
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(overlay).toHaveAttribute("data-probe", "ready");
  await expect(overlay).toHaveCSS("width", "350px");
  const height = Math.floor(700 * (350 / 500));
  await expect(overlay).toHaveCSS("height", String(height) + "px");
  const canvas = page.locator(".page-canvas").first();
  await expect(canvas).toHaveAttribute("width", "350");
  await expect(canvas).toHaveAttribute("height", String(height));
});

test("a delayed first file cannot replace the annotated second file", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    File.prototype.arrayBuffer = async function () {
      if (this.name === "slow.pdf") {
        await new Promise<void>((resolve) => {
          window.addEventListener(
            "release-file",
            () => {
              resolve();
            },
            { once: true },
          );
        });
      }
      return Blob.prototype.arrayBuffer.call(this);
    };
  });
  const first = await PDFDocument.create();
  first.addPage([300, 300]);
  const input = page.getByTestId("file-input");
  await input.setInputFiles({
    name: "slow.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await first.save()),
  });
  await input.setInputFiles({
    name: "second.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeFixture()),
  });
  await place(page, "rect");
  await expect(page.locator("[data-annot]")).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new Event("release-file")));
  // Allow the released one-page document to complete its worker round trip.
  await page.waitForTimeout(1000);
  await expect(page.getByTestId("overlay-1")).toBeVisible();
  await expect(page.locator("[data-annot]")).toHaveCount(1);
  const result = await PDFDocument.load(await exportBytes(page));
  expect(result.getPageCount()).toBe(2);
  expect(result.getPage(0).getWidth()).toBe(500);
  expect(firstPageContent(result)).toContain(" RG");
});
