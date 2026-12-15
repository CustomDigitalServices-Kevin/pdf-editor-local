// Page-plan reconstruction.
//
// The editor stores the final page order as a PageEntry[]. When that plan is
// the identity (every page is the original, in order), we mutate the loaded
// document in place — this preserves the interactive AcroForm, which
// copyPages() does NOT carry over. Only when pages are reordered, inserted,
// deleted or imported do we rebuild a fresh document via copyPages.

import {
  PDFArray,
  PDFContentStream,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  degrees,
  decodePDFRawStream,
} from "@cantoo/pdf-lib";
import type { PDFPage, PDFObject } from "@cantoo/pdf-lib";
import type { PageEntry } from "./types";

function drawnNames(page: PDFPage) {
  const contents = page.node.Contents();
  if (!contents && page.node.has(PDFName.Contents)) throw new Error("Missing page content stream");
  const streams = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
  const decoder = new TextDecoder("latin1");
  const commands = streams
    .map((ref) => {
      const stream = page.doc.context.lookup(ref);
      if (stream instanceof PDFRawStream)
        return decoder.decode(decodePDFRawStream(stream).decode());
      if (stream instanceof PDFContentStream) return decoder.decode(stream.getUnencodedContents());
      throw new Error("Unreadable page content stream");
    })
    .join("\n");
  // Ignore comments and literal strings that merely mention an image operator.
  const code = commands.replace(/%[^\r\n]*|\((?:\\[\s\S]|[^\\)])*\)/g, " ");
  const used = new Set<string>();
  for (const match of code.matchAll(/\/([^\s/<>[\]()%]+)\s+Do(?=$|[\s/<>[\]()])/g)) {
    const name = match[1]?.replace(/#([\da-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    if (name) used.add(name);
  }
  return used;
}

// A Form can draw images using its page's resources. Leave those resources
// intact whenever the drawing commands cannot be accounted for directly.
function deletedImages(sources: PDFPage[], deleted: Set<PDFPage>) {
  const images = new Set<PDFObject>();
  const kept = new Set<PDFObject>();
  try {
    for (const page of sources) {
      const objects = page.node.Resources()?.lookup(PDFName.XObject);
      if (!(objects instanceof PDFDict)) continue;
      const removed = deleted.has(page);
      for (const name of drawnNames(page)) {
        const object = objects.lookup(PDFName.of(name));
        if (!(object instanceof PDFStream)) continue;
        const subtype = object.dict.lookup(PDFName.of("Subtype"));
        if (!removed && subtype === PDFName.of("Form")) return;
        if (subtype !== PDFName.of("Image")) continue;
        if (!removed) kept.add(object);
        else if (/^Image-\d+$/.test(name)) images.add(object);
      }
    }
  } catch {
    // Image cleanup is optional, including for unsupported stream filters.
    return;
  }
  for (const image of kept) images.delete(image);
  return images;
}

function resourcesForCopy(page: PDFPage, images: Set<PDFObject>) {
  const resources = page.node.Resources();
  const objects = resources?.lookup(PDFName.XObject);
  if (!resources || !(objects instanceof PDFDict)) return;
  const filtered = objects.clone();
  for (const key of objects.keys()) {
    const object = objects.lookup(key);
    if (object && images.has(object) && /^Image-\d+$/.test(key.decodeText())) filtered.delete(key);
  }
  const local = resources.clone();
  local.set(PDFName.XObject, filtered);
  return local;
}

/** True when the plan is exactly the original pages in their original order. */
export function isIdentityPlan(pages: PageEntry[], originalPageCount: number): boolean {
  if (pages.length !== originalPageCount) return false;
  return pages.every((p, i) => p.source.kind === "original" && p.source.index === i);
}

/** Resolve internal links only once the final page order is known. */
export function pageReferences(pages: PageEntry[], docPages: PDFPage[]) {
  const destinations = new Map<string, PDFRef>();
  pages.forEach(({ id }, index) => {
    const page = docPages[index];
    if (page) destinations.set(id, page.ref);
  });
  return destinations;
}

/** Apply each entry's absolute rotation to the matching page in order. */
export function applyRotations(docPages: PDFPage[], pages: PageEntry[]): void {
  pages.forEach((entry, i) => {
    const page = docPages[i];
    if (page) page.setRotation(degrees(entry.rotation));
  });
}

function linkDestination(annotation: PDFObject | undefined) {
  if (
    !(annotation instanceof PDFDict) ||
    annotation.lookup(PDFName.of("Subtype")) !== PDFName.of("Link")
  )
    return;
  const dest = annotation.lookup(PDFName.of("Dest"));
  if (dest instanceof PDFArray) return dest;
  const action = annotation.lookup(PDFName.of("A"));
  if (!(action instanceof PDFDict) || action.lookup(PDFName.of("S")) !== PDFName.of("GoTo")) return;
  const target = action.lookup(PDFName.of("D"));
  if (target instanceof PDFArray) return target;
}

function relinkCopies(copies: Map<PDFPage, PDFPage>, onMissingLink?: () => void) {
  const refs = new Map<PDFObject, PDFRef>();
  for (const [source, copy] of copies) refs.set(source.node, copy.ref);
  for (const [source, copy] of copies) {
    const original = source.node.lookup(PDFName.of("Annots"));
    const annotations = copy.node.lookup(PDFName.of("Annots"));
    if (!(original instanceof PDFArray) || !(annotations instanceof PDFArray)) continue;
    for (let i = original.size() - 1; i >= 0; i--) {
      const annotation = annotations.lookup(i);
      if (annotation instanceof PDFDict && annotation.has(PDFName.of("P"))) {
        annotation.set(PDFName.of("P"), copy.ref);
      }
      const dest = linkDestination(original.lookup(i));
      if (!dest) continue;
      const target = dest.get(0);
      if (!(target instanceof PDFRef || target instanceof PDFNumber)) continue;
      const page =
        target instanceof PDFNumber
          ? source.doc.getPages()[target.asNumber()]?.node
          : dest.lookup(0);
      const ref = page && refs.get(page);
      if (ref) linkDestination(annotation)?.set(0, ref);
      else {
        annotations.remove(i);
        onMissingLink?.();
      }
    }
  }
}

/**
 * Build a fresh document from the plan. Blank pages are created at their given
 * size; original/imported pages are copied from their source document.
 * `importedDocs` maps a docId to its already-loaded PDFDocument.
 */
export async function buildFinalDocument(
  originalDoc: PDFDocument,
  pages: PageEntry[],
  importedDocs: Map<string, PDFDocument>,
  onMissingLink?: () => void,
): Promise<PDFDocument> {
  const out = await PDFDocument.create();
  const copies = new Map<PDFPage, PDFPage>();

  // copyPages reads the requested nodes from getPages(). Block indirect
  // paths to other pages through links or a shared field's Kids and P.
  const docs = [originalDoc, ...importedDocs.values()];
  const sources = docs.flatMap((doc) => doc.getPages());
  const deleted = new Set(sources);
  const planned = pages.map(({ source }) => {
    if (source.kind === "blank") return source;
    const doc = source.kind === "original" ? originalDoc : importedDocs.get(source.docId);
    if (!doc) throw new Error("buildFinalDocument: missing imported document");
    const page = doc.getPage(source.index);
    deleted.delete(page);
    return { ...source, page };
  });
  const resources = new Map<PDFPage, PDFObject | undefined>();
  const images = deleted.size ? deletedImages(sources, deleted) : undefined;
  const children = new Map<PDFDict, PDFObject | undefined>();
  const kids = PDFName.of("Kids");
  try {
    // Widgets survive copyPages even when the AcroForm catalog does not.
    for (const page of sources) {
      const annotations = deleted.size ? page.node.Annots() : undefined;
      for (let i = 0; annotations && i < annotations.size(); i++) {
        const widget = annotations.lookup(i);
        if (
          !(widget instanceof PDFDict) ||
          widget.get(PDFName.of("Subtype")) !== PDFName.of("Widget")
        )
          continue;
        const field = widget.has(PDFName.of("T")) ? widget : widget.lookup(PDFName.of("Parent"));
        if (!(field instanceof PDFDict)) continue;
        // Keep the Parent chain for qualified names and inherited attributes.
        let parent = field.lookup(PDFName.Parent);
        while (parent instanceof PDFDict && !children.has(parent)) {
          children.set(parent, parent.get(kids));
          parent.delete(kids);
          parent = parent.lookup(PDFName.Parent);
        }
      }
    }
    for (const page of sources) page.doc.context.assign(page.ref, PDFNull);
    for (const src of planned) {
      if (src.kind === "blank") {
        out.addPage([src.width, src.height]);
        continue;
      }
      const { page } = src;
      const local = images?.size && !resources.has(page) && resourcesForCopy(page, images);
      if (local) {
        resources.set(page, page.node.get(PDFName.Resources));
        page.node.set(PDFName.Resources, local);
      }
      const [copied] = await out.copyPages(page.doc, [src.index]);
      if (!copied) throw new Error(`buildFinalDocument: missing source page ${src.index}`);
      copies.set(page, copied);
      out.addPage(copied);
    }
  } finally {
    for (const [page, original] of resources) {
      if (original) page.node.set(PDFName.Resources, original);
      else page.node.delete(PDFName.Resources);
    }
    for (const page of sources) page.doc.context.assign(page.ref, page.node);
    for (const [parent, siblings] of children) if (siblings) parent.set(kids, siblings);
  }

  relinkCopies(copies, onMissingLink);
  applyRotations(out.getPages(), pages);
  return out;
}
