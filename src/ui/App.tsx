import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale } from "../i18n/LocaleProvider";
import { loadPdf, getPageInfo } from "../engines/pdf/render";
import type { PdfDoc } from "../engines/pdf/render";
import type { Annotation, PageEntry, PageRotation } from "../core/types";
import { EncryptedPDFError, PDFDocument } from "@cantoo/pdf-lib";
import { exportPdf, UnsupportedCharacters } from "../core/export";
import { arrowDelta, rotateWithPage, translateAnnotation } from "../state/geometry";
import { DEFAULT_STYLE, uid } from "../state/defaults";
import type { Style, ToolId } from "../state/defaults";
import { loadedPreviewFont, loadHandwritingFontBytes } from "./font-loader";
import { Toolbar } from "./Toolbar";
import { PageView } from "./PageView";
import type { PendingImage } from "./PageView";
import { ElementsPanel } from "./ElementsPanel";
import { Thumbnails } from "./Thumbnails";
import { Dropzone } from "./Dropzone";
import { SignatureDialog } from "./SignatureDialog";
import { IconZoomIn, IconZoomOut, IconDownload, IconFile, IconGlobe } from "./icons";

const A4 = { w: 595.28, h: 841.89 };

function normalizeRotation(deg: number): PageRotation {
  return ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as PageRotation;
}

type WorkspacePage = PageEntry & { width: number; height: number };

type Notice =
  | "notPdf"
  | "damagedPdf"
  | "protectedPdf"
  | "missingLink"
  | "exportError"
  | "imageError"
  | UnsupportedCharacters;
const panels = { toolrail: "tools", "pages-panel": "pages", elements: "elements" } as const;

function fitScale(width: number, viewport: number) {
  const available = viewport - (viewport < 900 ? 40 : 660);
  return Math.min(1.8, Math.max(1, available) / width);
}

function needsOrientation(bytes: Uint8Array) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff;) {
    const marker = bytes[i + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const end = i + 2 + data.getUint16(i + 2);
    const tiff = i + 10;
    if (
      marker === 0xe1 &&
      end <= bytes.length &&
      tiff + 8 <= end &&
      data.getUint32(i + 4) === 0x45786966
    ) {
      const little = data.getUint16(tiff) === 0x4949;
      const directory = tiff + data.getUint32(tiff + 4, little);
      if (directory + 2 > end) return false;
      const count = data.getUint16(directory, little);
      for (let j = 0, tag = directory + 2; j < count && tag + 12 <= end; j++, tag += 12) {
        if (data.getUint16(tag, little) === 0x0112) {
          const orientation = data.getUint16(tag + 8, little);
          return orientation >= 2 && orientation <= 8;
        }
      }
    }
    i = end;
  }
  return false;
}

/** Fit an image to a sensible default footprint (view points). */
async function prepareImage(bytes: Uint8Array, mime: string) {
  const bmp = await createImageBitmap(new Blob([bytes.slice()], { type: mime }));
  try {
    const nw = bmp.width || 1;
    const nh = bmp.height || 1;
    // The browser applies EXIF orientation, whereas PDF JPEG streams use raw pixels.
    if (mime === "image/jpeg" && needsOrientation(bytes)) {
      const canvas = new OffscreenCanvas(nw, nh);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Cannot orient JPEG");
      ctx.drawImage(bmp, 0, 0);
      const oriented = await canvas.convertToBlob({ type: mime, quality: 0.95 });
      bytes = new Uint8Array(await oriented.arrayBuffer());
    }
    let w = 180;
    let h = (180 * nh) / nw;
    if (h > 260) {
      h = 260;
      w = (260 * nw) / nh;
    }
    return { bytes, w: Math.round(w), h: Math.round(h) };
  } finally {
    bmp.close();
  }
}

function download(bytes: Uint8Array, name: string): void {
  const blob = new Blob([bytes.slice()], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

export function App() {
  const { t, locale, setLocale } = useLocale();
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PdfDoc | null>(null);
  const [blankSize, setBlankSize] = useState(A4);
  const [pages, setPages] = useState<WorkspacePage[]>([]);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const initialPages = useRef<PageEntry[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [panel, setPanel] = useState<keyof typeof panels | null>(null);
  const [tool, setTool] = useState<ToolId>("select");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number | null>(null);
  const [viewport, setViewport] = useState(window.innerWidth);
  const widestPage = pages.reduce(
    (width, p) => Math.max(width, p.rotation % 180 ? p.height : p.width),
    1,
  );
  const fitted = fitScale(widestPage, viewport);
  const scale = zoom ?? fitted;
  useEffect(() => {
    const resize = () => {
      if (viewport === window.innerWidth) return;
      setViewport(window.innerWidth);
    };
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
    };
  }, [viewport]);
  const [activePage, setActivePage] = useState(0);
  const [pendingImage, setPendingImage] = useState<PendingImage | null>(null);
  const [signOpen, setSignOpen] = useState(false);
  const [busy, setBusy] = useState<"merging" | "exporting" | null>(null);
  // Session preference for new text boxes: the font last chosen in the
  // properties (a handwriting choice sticks for the next boxes).
  const [textStyle, setTextStyle] = useState<Style>(DEFAULT_STYLE);

  // Imported PDFs: pdfjs proxy for on-screen render, raw bytes for export.
  const importedDocs = useRef(new Map<string, PdfDoc>());
  const importedBytes = useRef(new Map<string, Uint8Array>());
  const loadVersion = useRef(0);

  const loadFile = async (file: File, merge = false) => {
    const version = ++loadVersion.current;
    const current = () => version === loadVersion.current;
    setNotice(null);
    if (merge) setBusy("merging");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!current()) return;
      if (!bytes.length) {
        setNotice("damagedPdf");
        return;
      }
      if (!new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-")) {
        setNotice("notPdf");
        return;
      }
      // Check the export reader too: PDF.js can display some encrypted files.
      const source = await PDFDocument.load(bytes);
      if (!current()) return;
      const doc = await loadPdf(bytes);
      if (!current() || !doc.numPages || source.getPageCount() !== doc.numPages) {
        if (current()) setNotice("damagedPdf");
        await doc.loadingTask.destroy();
        return;
      }
      const infos = await Promise.all(
        Array.from({ length: doc.numPages }, (_, i) => getPageInfo(doc, i + 1)),
      );
      if (!current()) {
        await doc.loadingTask.destroy();
        return;
      }
      const docId = uid();
      const entries = infos.map((info, index): WorkspacePage => ({
        width: info.mediaWidth,
        height: info.mediaHeight,
        id: uid(),
        source: merge ? { kind: "imported", docId, index } : { kind: "original", index },
        rotation: normalizeRotation(info.intrinsicRotation),
      }));
      if (merge) {
        importedDocs.current.set(docId, doc);
        importedBytes.current.set(docId, bytes);
        setPages((prev) => [...prev, ...entries]);
        return;
      }
      setPdfBytes(bytes);
      setPdfDoc(doc);
      setAnnotations([]);
      setSelectedId(null);
      setEditingId(null);
      setTool("select");
      setPendingImage(null);
      setZoom(null);
      setBlankSize(infos[0] ? { w: infos[0].mediaWidth, h: infos[0].mediaHeight } : A4);
      initialPages.current = entries;
      setPages(entries);
      setActivePage(0);
    } catch (error) {
      if (!current()) return;
      setNotice(
        error instanceof EncryptedPDFError ||
          (error instanceof Error && error.name === "PasswordException")
          ? "protectedPdf"
          : "damagedPdf",
      );
    } finally {
      if (current()) setBusy(null);
    }
  };

  const reset = () => {
    const changed =
      pages.length !== initialPages.current.length ||
      pages.some((p, i) => {
        const original = initialPages.current[i];
        return p.id !== original?.id || p.rotation !== original.rotation;
      });
    if ((changed || annotations.length) && !window.confirm(t("discardChanges"))) return;
    setNotice(null);
    setPanel(null);
    setEditingId(null);
    initialPages.current = [];
    setZoom(null);
    setPdfBytes(null);
    setPdfDoc(null);
    setPages([]);
    setAnnotations([]);
    setSelectedId(null);
    setTool("select");
    setPendingImage(null);
    importedDocs.current.clear();
    importedBytes.current.clear();
  };

  const setPending = (
    type: "image" | "signature",
    bytes: Uint8Array,
    mime: "image/png" | "image/jpeg",
  ) => {
    void prepareImage(bytes, mime).then(
      (image) => {
        setPendingImage({ type, mime, ...image });
      },
      () => {
        setPendingImage(null);
        setTool("select");
        setNotice("imageError");
      },
    );
  };

  const onCreate = (a: Annotation) => {
    setAnnotations((prev) => [...prev, a]);
    setSelectedId(a.id);
    setActivePage(a.page);
    if (a.type === "text" || a.type === "image" || a.type === "signature" || a.type === "link") {
      setTool("select");
    }
    if (a.type === "image" || a.type === "signature") setPendingImage(null);
    // A fresh text box opens straight into inline editing.
    if (a.type === "text") setEditingId(a.id);
  };

  const onUpdate = (id: string, next: Annotation) => {
    setAnnotations((prev) => prev.map((a) => (a.id === id ? next : a)));
    if (next.type === "text") {
      setTextStyle((s) =>
        s.fontFamily === next.fontFamily ? s : { ...s, fontFamily: next.fontFamily },
      );
    }
  };

  // An empty box (nothing typed, or everything erased) is dropped rather than
  // left invisible on the page.
  const commitText = (id: string, text: string) => {
    setEditingId(null);
    if (text.trim() === "") {
      setAnnotations((prev) => prev.filter((a) => a.id !== id));
      setSelectedId((sel) => (sel === id ? null : sel));
      return;
    }
    setAnnotations((prev) =>
      prev.map((a) => (a.id === id && a.type === "text" ? { ...a, text } : a)),
    );
  };

  const deleteById = (id: string) => {
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
    if (selectedId === id) setSelectedId(null);
    if (editingId === id) setEditingId(null);
  };

  const onDeleteSelected = useCallback(() => {
    if (!selectedId) return;
    setAnnotations((prev) => prev.filter((a) => a.id !== selectedId));
    setSelectedId(null);
  }, [selectedId]);

  // Delete (Suppr) removes the selected element. Backspace never does: it is
  // an editing key, and the inline text editor is a contentEditable div that
  // the old INPUT/TEXTAREA guard did not cover (Kevin 2026-08-25: a typo fix
  // deleted the whole text box).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!selectedId || signOpen || e.defaultPrevented) return;
      const delta = arrowDelta(e.key, e.shiftKey ? 10 : 1);
      if (!delta && e.key !== "Delete") return;
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        const tag = active.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (active.isContentEditable) return;
      }
      e.preventDefault();
      if (!delta) onDeleteSelected();
      else
        setAnnotations((prev) =>
          prev.map((a) => (a.id === selectedId ? translateAnnotation(a, delta.dx, delta.dy) : a)),
        );
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [selectedId, onDeleteSelected, signOpen]);

  const pickTool = (id: ToolId) => {
    if (id !== "signature") setPanel(null);
    setTool(id);
    setSelectedId(null);
    if (id === "image") {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/jpeg";
      input.onchange = () => {
        const f = input.files?.[0];
        if (!f) return;
        void f.arrayBuffer().then((buf) => {
          setPending(
            "image",
            new Uint8Array(buf),
            f.type === "image/png" ? "image/png" : "image/jpeg",
          );
        });
      };
      input.click();
    } else if (id === "signature") {
      setSignOpen(true);
    } else {
      setPendingImage(null);
    }
  };

  // --- page operations, keeping annotation.page indices consistent ---
  const rotatePage = (i: number) => {
    const page = pages[i];
    if (!page) return;
    const height = page.rotation % 180 ? page.width : page.height;
    setAnnotations((prev) =>
      prev.map((a) =>
        a.page === i
          ? rotateWithPage(
              a,
              height,
              a.type === "text" ? loadedPreviewFont(a.fontFamily) : undefined,
            )
          : a,
      ),
    );
    setPages((prev) =>
      prev.map((p, idx) =>
        idx === i ? { ...p, rotation: ((p.rotation + 90) % 360) as PageRotation } : p,
      ),
    );
  };

  const deletePage = (i: number) => {
    if (pages.length <= 1) return;
    setActivePage((active) => Math.min(active > i ? active - 1 : active, pages.length - 2));
    setPages((prev) => prev.filter((_, idx) => idx !== i));
    setAnnotations((prev) =>
      prev.filter((a) => a.page !== i).map((a) => (a.page > i ? { ...a, page: a.page - 1 } : a)),
    );
    setSelectedId(null);
  };

  const insertBlank = () => {
    const at = activePage;
    const entry: WorkspacePage = {
      width: blankSize.w,
      height: blankSize.h,
      id: uid(),
      source: { kind: "blank", width: blankSize.w, height: blankSize.h },
      rotation: 0,
    };
    setPages((prev) => [...prev.slice(0, at + 1), entry, ...prev.slice(at + 1)]);
    setAnnotations((prev) => prev.map((a) => (a.page > at ? { ...a, page: a.page + 1 } : a)));
  };

  const mergePdf = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf";
    input.onchange = () => {
      const f = input.files?.[0];
      if (!f) return;
      void loadFile(f, true);
    };
    input.click();
  };

  const movePage = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= pages.length) return;
    setActivePage((active) => (active === i ? j : active === j ? i : active));
    setPages((prev) => {
      const copy = [...prev];
      const a = copy[i];
      const b = copy[j];
      if (a && b) {
        copy[i] = b;
        copy[j] = a;
      }
      return copy;
    });
    setAnnotations((prev) =>
      prev.map((a) => (a.page === i ? { ...a, page: j } : a.page === j ? { ...a, page: i } : a)),
    );
  };

  const doExport = async () => {
    if (!pdfBytes) return;
    setNotice(null);
    setBusy("exporting");
    try {
      const overflow = new Set<number>();
      const warnings = { missingLink: false };
      const bytes = await exportPdf({
        originalBytes: pdfBytes,
        doc: { annotations, pages, form: {} },
        importedBytes: importedBytes.current,
        loadFontBytes: loadHandwritingFontBytes,
        onMissingLink: () => {
          warnings.missingLink = true;
        },
        onTextOverflow: (pageNumber) => {
          overflow.add(pageNumber);
        },
      });
      if (overflow.size) {
        const label = t(overflow.size === 1 ? "linkPage" : "pages");
        if (!window.confirm(`${label} ${[...overflow].join(", ")}. ${t("textOverflow")}`)) return;
      }
      download(bytes, "edited.pdf");
      if (warnings.missingLink) setNotice("missingLink");
    } catch (error) {
      setNotice(error instanceof UnsupportedCharacters ? error : "exportError");
    } finally {
      setBusy(null);
    }
  };

  const characterLabel = (c: string) => {
    if (c === "\u202f") return `${t("narrowNoBreakSpace")} (U+202F)`;
    if (/[\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cn}]/u.test(c)) {
      return `U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
    }
    return c;
  };
  const message = notice && (
    <div role="alert" className="notice">
      {notice instanceof UnsupportedCharacters
        ? `${t("missingCharacters")} ${notice.characters.map(characterLabel).join(" ")}. ${notice.suggestion ? t("tryFont") + " " + notice.suggestion + "." : t("replaceCharacters")}`
        : t(notice)}
      <button
        type="button"
        aria-label={t("close")}
        onClick={() => {
          setNotice(null);
        }}
      >
        ×
      </button>
    </div>
  );

  const zoomPct = Math.round(scale * 100);

  const localeBtn = (
    <button
      type="button"
      className="btn btn-ghost"
      aria-label={t("language")}
      onClick={() => {
        setLocale(locale === "fr" ? "en" : "fr");
      }}
    >
      <IconGlobe />
      {locale === "fr" ? "EN" : "FR"}
    </button>
  );

  if (!pdfDoc) {
    return (
      <div className="app">
        <header className="topbar">
          <span className="brand">
            <span className="brand-dot" />
            {t("appTitle")}
          </span>
          <span className="spacer" />
          {localeBtn}
        </header>
        <main className="landing">
          <div className="hero">
            <h1>{t("appTitle")}</h1>
            <p>{t("tagline")}</p>
          </div>
          {message}
          <Dropzone
            onFile={(f) => {
              void loadFile(f);
            }}
          />
          <span className="privacy-badge">{t("privacyNote")}</span>
        </main>
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">
          <span className="brand-dot" />
          {t("appTitle")}
        </span>
        <span className="spacer" />
        <div className="seg">
          <button
            type="button"
            aria-label={t("zoomOut")}
            onClick={() => {
              setZoom(Math.max(Math.min(0.5, fitted), scale - 0.15));
            }}
          >
            <IconZoomOut />
          </button>
          <span className="zoom-val">{zoomPct}%</span>
          <button
            type="button"
            aria-label={t("zoomIn")}
            onClick={() => {
              setZoom(Math.min(3, scale + 0.15));
            }}
          >
            <IconZoomIn />
          </button>
        </div>
        <div className="top-actions">
          <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={reset}>
            <IconFile />
            {t("newFile")}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy !== null}
            onClick={() => {
              void doExport();
            }}
            data-testid="export-btn"
          >
            <IconDownload />
            {t(busy ?? "export")}
          </button>
          {localeBtn}
        </div>
      </header>

      {message}
      <div className="panel-toggles">
        {(Object.keys(panels) as (keyof typeof panels)[]).map((id) => (
          <button
            key={id}
            type="button"
            className="btn"
            aria-controls={id}
            aria-expanded={panel === id}
            onClick={() => {
              setPanel(panel === id ? null : id);
            }}
          >
            {t(panels[id])}
          </button>
        ))}
      </div>
      <div className="workspace" data-panel={panel}>
        <Toolbar tool={tool} onTool={pickTool} />
        <Thumbnails
          pages={pages}
          activePage={activePage}
          onSelectPage={(i) => {
            setPanel(null);
            if (annotations.some((a) => a.id === selectedId && a.page !== i)) setSelectedId(null);
            setActivePage(i);
            document
              .getElementById(`page-${i}`)
              ?.scrollIntoView({ behavior: "smooth", block: "start" });
          }}
          onRotate={rotatePage}
          onDelete={deletePage}
          onMove={movePage}
          onInsertBlank={insertBlank}
          onMerge={mergePdf}
          busy={busy !== null}
        />

        <div className="canvas">
          {pages.map((entry, i) => (
            <div
              className="page-wrap"
              id={`page-${i}`}
              key={entry.id}
              onPointerDown={() => {
                setActivePage(i);
              }}
            >
              <PageView
                pdfDoc={pdfDoc}
                importedDoc={
                  entry.source.kind === "imported"
                    ? (importedDocs.current.get(entry.source.docId) ?? null)
                    : null
                }
                entry={entry}
                pageIndex={i}
                scale={scale}
                annotations={annotations.filter((a) => a.page === i)}
                selectedId={selectedId}
                editingId={editingId}
                tool={tool}
                style={textStyle}
                pendingImage={pendingImage}
                onCreate={onCreate}
                onUpdate={onUpdate}
                onSelect={setSelectedId}
                onStartEdit={setEditingId}
                onCommitText={commitText}
              />
            </div>
          ))}
        </div>

        <ElementsPanel
          annotations={annotations}
          selectedId={selectedId}
          pages={pages}
          onSelect={(id) => {
            setSelectedId(id);
            const a = annotations.find((x) => x.id === id);
            if (a) {
              setActivePage(a.page);
              document
                .getElementById(`page-${a.page}`)
                ?.scrollIntoView({ behavior: "smooth", block: "center" });
            }
          }}
          onChange={(next) => {
            onUpdate(next.id, next);
          }}
          onDelete={deleteById}
        />
      </div>

      {signOpen && (
        <SignatureDialog
          onCancel={() => {
            setSignOpen(false);
            setTool("select");
          }}
          onDone={(bytes) => {
            setSignOpen(false);
            setPending("signature", bytes, "image/png");
          }}
        />
      )}
    </div>
  );
}
