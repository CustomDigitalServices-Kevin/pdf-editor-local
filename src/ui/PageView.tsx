import { useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import type { PdfDoc } from "../engines/pdf/render";
import { renderPage } from "../engines/pdf/render";
import type { Annotation, PageEntry, LineAnnot, InkAnnot, ImageAnnot } from "../core/types";
import type { Style, ToolId } from "../state/defaults";
import {
  PLACEMENT_TOOLS,
  defaultBoxSize,
  createInkAnnotation,
  createLineTool,
  createRectTool,
  createTextAnnotation,
  createImageAnnotation,
} from "../state/defaults";
import { annotationRect, resizeAnnotation, translateAnnotation } from "../state/geometry";
import { useLocale } from "../i18n/LocaleProvider";
import { fontCss, isHandwritingFont } from "../core/fonts";
import type { PDFFont } from "@cantoo/pdf-lib";
import { layoutText } from "../core/text-layout";
import { ensureHandwritingFace, previewFont } from "./font-loader";
import { probePageText, makeMeasurer, sampleColorAt } from "../engines/pdf/text-probe";
import { dotRunAt, nearestStyleSource, styleFromItem } from "../state/text-probe";
import type { ProbeItem, Measure } from "../state/text-probe";
import type { TextOverrides } from "../state/defaults";

const ACCENT = "#f0883e";
const WHITE = { r: 1, g: 1, b: 1 };

export type PendingImage = {
  type: "image" | "signature";
  bytes: Uint8Array;
  mime: "image/png" | "image/jpeg";
  /** default footprint in view points */
  w: number;
  h: number;
};

type Props = {
  pdfDoc: PdfDoc | null;
  importedDoc: PdfDoc | null;
  entry: PageEntry;
  pageIndex: number; // final index
  scale: number;
  annotations: Annotation[];
  selectedId: string | null;
  tool: ToolId;
  style: Style;
  pendingImage: PendingImage | null;
  editingId: string | null;
  onCreate: (a: Annotation) => void;
  onUpdate: (id: string, next: Annotation) => void;
  onSelect: (id: string | null) => void;
  onStartEdit: (id: string) => void;
  onCommitText: (id: string, text: string) => void;
};

type Drag =
  | { mode: "create-line"; x0: number; y0: number; x1: number; y1: number }
  | { mode: "create-ink"; points: Array<[number, number]> }
  | { mode: "move"; id: string; orig: Annotation; startVx: number; startVy: number }
  | {
      mode: "resize";
      id: string;
      orig: Annotation;
      startVx: number;
      startVy: number;
      font: PDFFont | null;
    };

type Placement = { w: number; h: number; round: boolean; img: PendingImage | null };

export function PageView(props: Props) {
  const { pdfDoc, importedDoc, entry, pageIndex, scale, annotations, selectedId, tool, style } =
    props;
  const { t } = useLocale();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const hintRef = useRef<HTMLSpanElement | null>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [drag, setDrag] = useState<Drag | null>(null);
  // The page's own text runs (view points), for dotted-zone snapping and
  // style detection. Filled after each render (pdf.js resolves fonts then).
  const [probe, setProbe] = useState<ProbeItem[]>([]);
  // Exposed as data-probe on the overlay so tests can wait for the text scan.
  const [probeReady, setProbeReady] = useState(false);
  const measurerRef = useRef<((item: ProbeItem) => Measure | null) | null>(null);
  const measurerFor = (item: ProbeItem): Measure | null => {
    measurerRef.current ??= makeMeasurer();
    return measurerRef.current(item);
  };

  // What a click will drop, or null for select/stroke tools.
  const placement = useMemo<Placement | null>(() => {
    if (!PLACEMENT_TOOLS.includes(tool)) return null;
    if (tool === "image" || tool === "signature") {
      return props.pendingImage
        ? {
            w: props.pendingImage.w,
            h: props.pendingImage.h,
            round: false,
            img: props.pendingImage,
          }
        : null;
    }
    const s = defaultBoxSize(tool, style);
    return { w: s.w, h: s.h, round: tool === "ellipse", img: null };
  }, [tool, props.pendingImage, style]);

  const ghostUrl = useMemo(() => {
    if (placement?.img) {
      return URL.createObjectURL(
        new Blob([placement.img.bytes.slice()], { type: placement.img.mime }),
      );
    }
    return null;
  }, [placement?.img]);
  useEffect(
    () => () => {
      if (ghostUrl) URL.revokeObjectURL(ghostUrl);
    },
    [ghostUrl],
  );

  // Render the page (or a white blank) whenever inputs change.
  useEffect(() => {
    const controller = new AbortController();
    const alive = () => !controller.signal.aborted;
    const canvas = canvasRef.current;
    if (!canvas) return;
    setProbeReady(false);
    const src = entry.source;
    if (src.kind === "blank") {
      const swap = entry.rotation % 180 !== 0;
      const w = Math.floor((swap ? src.height : src.width) * scale);
      const h = Math.floor((swap ? src.width : src.height) * scale);
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
      }
      setSize({ w, h });
      setProbe([]);
      setProbeReady(true);
      return;
    }
    const doc = src.kind === "imported" ? importedDoc : pdfDoc;
    if (doc) {
      renderPage(doc, src.index + 1, canvas, scale, entry.rotation, controller.signal)
        .then(async (s) => {
          if (!alive()) return;
          setSize({ w: s.widthPx, h: s.heightPx });
          // Fonts are registered by the render above, so measuring is exact.
          measurerRef.current = null;
          const items = await probePageText(doc, src.index + 1, entry.rotation);
          if (alive()) {
            setProbe(items);
            setProbeReady(true);
          }
        })
        .catch(() => {
          /* render failure leaves the previous frame */
        });
    }
    return () => {
      controller.abort();
    };
  }, [pdfDoc, importedDoc, entry.source, entry.rotation, scale]);

  /**
   * Smart text placement: on a dotted "write here" zone the box replaces the
   * dots (exact rect, white fill); elsewhere it copies the neighbouring text's
   * font, size and colour. A chosen handwriting font is kept either way.
   */
  const smartText = (vx: number, vy: number): { x: number; y: number; o: TextOverrides } => {
    const canvas = canvasRef.current;
    const hit = dotRunAt(probe, vx, vy, measurerFor);
    const anchor = hit ? { x: hit.rect.x, y: hit.rect.y + hit.rect.h / 2 } : { x: vx, y: vy };
    const source = nearestStyleSource(probe, anchor.x, anchor.y) ?? hit?.item ?? null;
    const o: TextOverrides = { text: t("text") };
    if (source) {
      const detected = styleFromItem(source);
      if (!isHandwritingFont(style.fontFamily)) o.fontFamily = detected.fontFamily;
      o.fontSize = detected.fontSize;
      const color = canvas ? sampleColorAt(canvas, source.rect, scale) : null;
      if (color) o.color = color;
    }
    const fontSize = o.fontSize ?? style.fontSize;
    if (hit) {
      const h = Math.max(hit.rect.h, fontSize * 1.25);
      o.w = Math.max(hit.rect.w, 24);
      o.h = h;
      o.text = "";
      o.background = WHITE;
      return { x: hit.rect.x, y: hit.rect.y - (h - hit.rect.h), o };
    }
    o.h = fontSize * 1.6;
    return { x: vx - 220 / 2, y: vy - o.h / 2, o };
  };

  /** Move the ghost onto a dotted zone (or back to its default footprint). */
  const snapGhost = (vx: number, vy: number): void => {
    const el = ghostRef.current;
    if (!el || !placement) return;
    const hit = tool === "text" ? dotRunAt(probe, vx, vy, measurerFor) : null;
    if (hit) {
      el.classList.add("snap");
      el.style.width = `${hit.rect.w * scale}px`;
      el.style.height = `${hit.rect.h * scale}px`;
      el.style.transform = `translate3d(${hit.rect.x * scale}px, ${hit.rect.y * scale}px, 0)`;
      if (hintRef.current) hintRef.current.textContent = t("replaceDotsHint");
      return;
    }
    el.classList.remove("snap");
    el.style.width = `${placement.w * scale}px`;
    el.style.height = `${placement.h * scale}px`;
    const gx = (vx - placement.w / 2) * scale;
    const gy = (vy - placement.h / 2) * scale;
    el.style.transform = `translate3d(${gx}px, ${gy}px, 0)`;
    if (hintRef.current) hintRef.current.textContent = t("placeHint");
  };

  const toView = (clientX: number, clientY: number): { vx: number; vy: number } => {
    const rect = overlayRef.current?.getBoundingClientRect();
    return { vx: (clientX - (rect?.left ?? 0)) / scale, vy: (clientY - (rect?.top ?? 0)) / scale };
  };

  const place = (vx: number, vy: number) => {
    if (placement) {
      const x = vx - placement.w / 2;
      const y = vy - placement.h / 2;
      if (tool === "text") {
        const smart = smartText(vx, vy);
        props.onCreate(createTextAnnotation(pageIndex, smart.x, smart.y, style, smart.o));
      } else if ((tool === "image" || tool === "signature") && placement.img) {
        props.onCreate(
          createImageAnnotation(
            placement.img.type,
            pageIndex,
            { x, y, w: placement.w, h: placement.h },
            placement.img.bytes,
            placement.img.mime,
          ),
        );
      } else {
        props.onCreate(
          createRectTool(tool, pageIndex, { x, y, w: placement.w, h: placement.h }, style),
        );
      }
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.key !== "Enter" || !size.w) return;
    e.preventDefault();
    const x = size.w / (2 * scale);
    const y = size.h / (2 * scale);
    if (tool === "line" || tool === "arrow") {
      props.onCreate(createLineTool(tool, pageIndex, x - 50, y, x + 50, y, style));
    } else if (tool === "ink") {
      props.onCreate(
        createInkAnnotation(
          pageIndex,
          [
            [x - 50, y],
            [x + 50, y],
          ],
          style,
        ),
      );
    } else {
      place(x, y);
    }
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const { vx, vy } = toView(e.clientX, e.clientY);
    overlayRef.current?.setPointerCapture(e.pointerId);
    if (tool === "select") {
      props.onSelect(null);
    } else if (placement) {
      place(vx, vy);
    } else if (tool === "line" || tool === "arrow") {
      setDrag({ mode: "create-line", x0: vx, y0: vy, x1: vx, y1: vy });
    } else if (tool === "ink") {
      setDrag({ mode: "create-ink", points: [[vx, vy]] });
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const { vx, vy } = toView(e.clientX, e.clientY);
    if (drag) {
      if (drag.mode === "create-line") {
        setDrag({ ...drag, x1: vx, y1: vy });
      } else if (drag.mode === "create-ink") {
        setDrag({ mode: "create-ink", points: [...drag.points, [vx, vy]] });
      } else if (drag.mode === "move") {
        props.onUpdate(
          drag.id,
          translateAnnotation(drag.orig, vx - drag.startVx, vy - drag.startVy),
        );
      } else {
        props.onUpdate(
          drag.id,
          resizeAnnotation(drag.orig, vx - drag.startVx, vy - drag.startVy, drag.font),
        );
      }
      return;
    }
    // Ghost: direct DOM transform, no React state per frame.
    if (placement) {
      const el = ghostRef.current;
      if (el) {
        el.style.display = "block";
        snapGhost(vx, vy);
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    overlayRef.current?.releasePointerCapture(e.pointerId);
    if (!drag) return;
    if (drag.mode === "create-line" && (tool === "line" || tool === "arrow")) {
      props.onCreate(createLineTool(tool, pageIndex, drag.x0, drag.y0, drag.x1, drag.y1, style));
    } else if (drag.mode === "create-ink" && drag.points.length >= 2) {
      props.onCreate(createInkAnnotation(pageIndex, drag.points, style));
    }
    setDrag(null);
  };

  const onPointerLeave = () => {
    const el = ghostRef.current;
    if (el) el.style.display = "none";
  };

  const startMove = (e: React.PointerEvent, a: Annotation) => {
    if (tool !== "select") return;
    e.stopPropagation();
    overlayRef.current?.setPointerCapture(e.pointerId);
    const { vx, vy } = toView(e.clientX, e.clientY);
    props.onSelect(a.id);
    setDrag({ mode: "move", id: a.id, orig: a, startVx: vx, startVy: vy });
  };

  const startResize = (e: React.PointerEvent, a: Annotation, font: PDFFont | null) => {
    e.stopPropagation();
    overlayRef.current?.setPointerCapture(e.pointerId);
    const { vx, vy } = toView(e.clientX, e.clientY);
    setDrag({ mode: "resize", id: a.id, orig: a, startVx: vx, startVy: vy, font });
  };

  return (
    <div className="page-view">
      <canvas ref={canvasRef} className="page-canvas" />
      <div
        ref={overlayRef}
        role="group"
        aria-label={`${t("linkPage")} ${pageIndex + 1}. ${t("keyboardHelp")}`}
        tabIndex={0}
        onFocus={(e) => {
          if (
            e.target === e.currentTarget &&
            selectedId &&
            !annotations.some((a) => a.id === selectedId)
          ) {
            props.onSelect(null);
          }
        }}
        onKeyDown={onKeyDown}
        className={`page-overlay${placement || tool === "line" || tool === "arrow" || tool === "ink" ? " placing" : ""}`}
        style={{ width: size.w, height: size.h }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          setDrag(null);
        }}
        onPointerLeave={onPointerLeave}
        data-testid={`overlay-${pageIndex}`}
        data-probe={probeReady ? "ready" : "pending"}
      >
        {annotations.map((a) => {
          if (a.type === "line" || a.type === "arrow" || a.type === "ink") {
            const vectorProps = {
              scale,
              selected: a.id === selectedId,
              onSelect: (e: React.PointerEvent) => {
                startMove(e, a);
              },
            };
            return (
              <svg key={a.id} className="vector-layer" width={size.w} height={size.h}>
                {a.type === "ink" ? (
                  <VectorInk a={a} {...vectorProps} />
                ) : (
                  <VectorLine a={a} {...vectorProps} />
                )}
              </svg>
            );
          }
          const rect = annotationRect(a);
          if (!rect) return null;
          return (
            <BoxAnnot
              key={a.id}
              a={a}
              rect={rect}
              scale={scale}
              selected={a.id === selectedId}
              editing={a.id === props.editingId}
              onMove={startMove}
              onResize={startResize}
              onStartEdit={() => {
                props.onStartEdit(a.id);
              }}
              onCommitText={(text) => {
                props.onCommitText(a.id, text);
              }}
            />
          );
        })}

        {drag && (
          <svg className="vector-layer" width={size.w} height={size.h}>
            <DraftVector drag={drag} scale={scale} />
          </svg>
        )}
        {placement && (
          <div
            ref={ghostRef}
            className={`ghost${placement.round ? " round" : ""}`}
            style={{ width: placement.w * scale, height: placement.h * scale }}
          >
            {ghostUrl && <img src={ghostUrl} alt="" />}
            <span ref={hintRef} className="ghost-hint">
              {t("placeHint")}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function rgbCss(c: { r: number; g: number; b: number }): string {
  return `rgb(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)})`;
}

// Uncontrolled contentEditable: the DOM owns the text during editing (no state
// per keystroke, so the caret never jumps). Value is committed on blur/Escape.
function EditableText({
  initial,
  onCommit,
  editorRef: ref,
}: {
  initial: string;
  onCommit: (text: string) => void;
  editorRef: React.RefObject<HTMLDivElement | null>;
}) {
  const original = useRef(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.textContent = original.current;
    // Focus on the NEXT frame, after the placing click's default focus has
    // settled: focusing during the same click would be immediately blurred
    // (the click moves focus to the page), unmounting the editor.
    const raf = requestAnimationFrame(() => {
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    return () => {
      cancelAnimationFrame(raf);
    };
    // Mount-only: never rewrite the node while the user is typing.
  }, [ref]);
  return (
    <div
      ref={ref}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      data-testid="text-edit"
      onPointerDown={(e) => {
        e.stopPropagation();
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          const overlay = e.currentTarget.closest<HTMLElement>(".page-overlay");
          e.currentTarget.blur();
          overlay?.focus({ preventScroll: true });
        }
      }}
      onBlur={() => {
        onCommit(ref.current?.innerText ?? "");
      }}
      style={{
        width: "100%",
        minHeight: "1em",
        overflowWrap: "anywhere",
        outline: "none",
        cursor: "text",
        whiteSpace: "pre-wrap",
      }}
    />
  );
}

function BoxAnnot(props: {
  a: Annotation;
  rect: { x: number; y: number; w: number; h: number };
  scale: number;
  selected: boolean;
  editing: boolean;
  onMove: (e: React.PointerEvent, annotation: Annotation) => void;
  onResize: (e: React.PointerEvent, annotation: Annotation, font: PDFFont | null) => void;
  onStartEdit: () => void;
  onCommitText: (text: string) => void;
}) {
  const { a, rect, scale, selected } = props;
  const editorRef = useRef<HTMLDivElement | null>(null);
  // A handwriting font is registered on first use; the browser re-lays out
  // the text once the FontFace joins document.fonts.
  const fontKey = a.type === "text" ? a.fontFamily : null;
  const [metrics, setMetrics] = useState<PDFFont | null>(null);
  useEffect(() => {
    if (!fontKey) return;
    let active = true;
    setMetrics(null);
    void previewFont(fontKey).then(
      (font) => {
        if (active) setMetrics(font);
      },
      () => {
        if (active) setMetrics(null);
      },
    );
    return () => {
      active = false;
    };
  }, [fontKey]);
  useEffect(() => {
    if (fontKey && isHandwritingFont(fontKey)) {
      ensureHandwritingFace(fontKey).catch(() => {
        /* the generic cursive fallback stays on screen; export reports it */
      });
    }
  }, [fontKey]);
  const style: React.CSSProperties = {
    position: "absolute",
    left: rect.x * scale,
    top: rect.y * scale,
    width: rect.w * scale,
    height: rect.h * scale,
    boxSizing: "border-box",
    transform: "rotation" in a ? `rotate(${a.rotation}deg)` : undefined,
    cursor: "move",
    outline: selected ? `1.5px solid ${ACCENT}` : "none",
  };

  let inner: React.ReactNode = null;
  // Pointer down precedes blur, so the editable DOM can be newer than the model.
  const dragBase = () => {
    if (a.type !== "text") return a;
    const text = editorRef.current?.innerText ?? a.text;
    const draft = { ...a, text };
    if (!metrics) return draft;
    const layout = layoutText(draft, metrics);
    return { ...draft, w: layout.width, h: layout.height };
  };
  if (a.type === "rect" || a.type === "ellipse") {
    style.border = a.stroke ? `${a.strokeWidth * scale}px solid ${rgbCss(a.stroke)}` : "none";
    style.background = a.fill ? rgbCss(a.fill) : "transparent";
    style.opacity = a.opacity;
    if (a.type === "ellipse") style.borderRadius = "50%";
  } else if (a.type === "highlight") {
    style.background = rgbCss(a.color);
    style.opacity = 0.4;
  } else if (a.type === "whiteout") {
    style.background = "#ffffff";
  } else if (a.type === "underline" || a.type === "strike") {
    const line: React.CSSProperties = {
      position: "absolute",
      left: 0,
      right: 0,
      height: Math.max(1, a.h * 0.06) * scale,
      transform: "translateY(-50%)",
      background: rgbCss(a.color),
      top: a.type === "underline" ? "92%" : "50%",
    };
    inner = <div style={line} />;
  } else if (a.type === "link") {
    style.border = `1px dashed ${ACCENT}`;
    style.background = "rgba(240,136,62,0.08)";
  } else if (a.type === "text") {
    style.color = rgbCss(a.color);
    const font = fontCss(a.fontFamily);
    style.fontFamily = font.fontFamily;
    style.fontWeight = font.fontWeight;
    style.fontStyle = font.fontStyle;
    if (a.background) style.background = rgbCss(a.background);
    style.fontSize = a.fontSize * scale;
    const layout = metrics ? layoutText(a, metrics) : null;
    style.lineHeight = `${(layout?.lineHeight ?? a.fontSize * 1.15) * scale}px`;
    style.textAlign = a.align;
    style.whiteSpace = "pre-wrap";
    style.overflowWrap = "anywhere";
    style.height = "auto";
    style.minHeight = rect.h * scale;
    if (props.editing) {
      style.cursor = "text";
      inner = <EditableText initial={a.text} onCommit={props.onCommitText} editorRef={editorRef} />;
    } else if (layout) {
      style.width = layout.width * scale;
      style.height = layout.height * scale;
      inner = (
        <svg
          width="100%"
          height="100%"
          style={{ display: "block", overflow: "visible", whiteSpace: "pre" }}
        >
          {layout.lines.map((line, i) => (
            <text
              key={i}
              x={line.x * scale}
              y={line.y * scale}
              fill="currentColor"
              textLength={line.length * scale}
              lengthAdjust="spacingAndGlyphs"
            >
              {line.text}
            </text>
          ))}
        </svg>
      );
    } else {
      inner = a.text;
    }
  } else if (a.type === "image" || a.type === "signature") {
    inner = <ImageAnnotImg a={a} />;
  }

  return (
    <div
      style={style}
      onPointerDown={(e) => {
        props.onMove(e, dragBase());
      }}
      onDoubleClick={a.type === "text" ? props.onStartEdit : undefined}
      data-annot={a.id}
    >
      {inner}
      {selected && annotationResizable(a) && (
        <div
          onPointerDown={(e) => {
            props.onResize(e, dragBase(), metrics);
          }}
          style={{
            position: "absolute",
            right: -6,
            bottom: -6,
            width: 12,
            height: 12,
            background: ACCENT,
            borderRadius: 2,
            cursor: "nwse-resize",
          }}
          data-resize={a.id}
        />
      )}
    </div>
  );
}

function annotationResizable(a: Annotation): boolean {
  return a.type !== "underline" && a.type !== "strike";
}

function ImageAnnotImg({ a }: { a: ImageAnnot }) {
  const url = useMemo(
    () => URL.createObjectURL(new Blob([a.bytes.slice()], { type: a.mime })),
    [a.bytes, a.mime],
  );
  useEffect(
    () => () => {
      URL.revokeObjectURL(url);
    },
    [url],
  );
  return (
    <img
      src={url}
      alt=""
      style={{ width: "100%", height: "100%", objectFit: "fill", pointerEvents: "none" }}
    />
  );
}

function VectorLine(props: {
  a: LineAnnot;
  scale: number;
  selected: boolean;
  onSelect: (e: React.PointerEvent) => void;
}) {
  const { a, scale, selected } = props;
  return (
    <g>
      <line
        x1={a.x1 * scale}
        y1={a.y1 * scale}
        x2={a.x2 * scale}
        y2={a.y2 * scale}
        stroke={rgbCss(a.stroke)}
        strokeWidth={a.strokeWidth * scale}
        strokeLinecap="round"
        onPointerDown={props.onSelect}
        style={{ cursor: "move" }}
      />
      {a.type === "arrow" && <ArrowHead a={a} scale={scale} />}
      {selected && (
        <line
          x1={a.x1 * scale}
          y1={a.y1 * scale}
          x2={a.x2 * scale}
          y2={a.y2 * scale}
          stroke={ACCENT}
          strokeWidth={1}
          strokeDasharray="4 3"
        />
      )}
    </g>
  );
}

function ArrowHead({ a, scale }: { a: LineAnnot; scale: number }) {
  const angle = Math.atan2((a.y2 - a.y1) * scale, (a.x2 - a.x1) * scale);
  const head = Math.max(6, a.strokeWidth * 4) * scale;
  const spread = (25 * Math.PI) / 180;
  const x2 = a.x2 * scale;
  const y2 = a.y2 * scale;
  const p = (sign: number) => ({
    x: x2 + head * Math.cos(angle + Math.PI + sign * spread),
    y: y2 + head * Math.sin(angle + Math.PI + sign * spread),
  });
  const a1 = p(1);
  const a2 = p(-1);
  return (
    <>
      <line
        x1={x2}
        y1={y2}
        x2={a1.x}
        y2={a1.y}
        stroke={rgbCss(a.stroke)}
        strokeWidth={a.strokeWidth * scale}
        strokeLinecap="round"
      />
      <line
        x1={x2}
        y1={y2}
        x2={a2.x}
        y2={a2.y}
        stroke={rgbCss(a.stroke)}
        strokeWidth={a.strokeWidth * scale}
        strokeLinecap="round"
      />
    </>
  );
}

function VectorInk(props: {
  a: InkAnnot;
  scale: number;
  selected: boolean;
  onSelect: (e: React.PointerEvent) => void;
}) {
  const { a, scale, selected } = props;
  const pts = a.points.map(([x, y]) => `${x * scale},${y * scale}`).join(" ");
  return (
    <polyline
      points={pts}
      fill="none"
      stroke={selected ? ACCENT : rgbCss(a.stroke)}
      strokeWidth={a.strokeWidth * scale}
      strokeLinecap="round"
      strokeLinejoin="round"
      onPointerDown={props.onSelect}
      style={{ cursor: "move" }}
    />
  );
}

function DraftVector({ drag, scale }: { drag: Drag | null; scale: number }) {
  if (!drag) return null;
  if (drag.mode === "create-line") {
    return (
      <line
        x1={drag.x0 * scale}
        y1={drag.y0 * scale}
        x2={drag.x1 * scale}
        y2={drag.y1 * scale}
        stroke={ACCENT}
        strokeWidth={2}
        strokeDasharray="4 3"
      />
    );
  }
  if (drag.mode === "create-ink") {
    const pts = drag.points.map(([x, y]) => `${x * scale},${y * scale}`).join(" ");
    return <polyline points={pts} fill="none" stroke={ACCENT} strokeWidth={2} />;
  }
  return null;
}
