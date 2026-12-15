import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type {
  Annotation,
  HandwritingFontKey,
  LinkTarget,
  PageEntry,
  Rgb,
  StandardFontKey,
  TextAlign,
} from "../core/types";
import {
  DEFAULT_HANDWRITING_FONT,
  HANDWRITING_FONTS,
  STANDARD_FONTS,
  fontCss,
  isHandwritingFont,
} from "../core/fonts";
import { ensureHandwritingFace } from "./font-loader";
import { useLocale } from "../i18n/LocaleProvider";

function rgbToHex(c: Rgb): string {
  const h = (v: number) =>
    Math.round(v * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}
function hexToRgb(hex: string): Rgb {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return { r: 0, g: 0, b: 0 };
  const [, rr = "0", gg = "0", bb = "0"] = m;
  return {
    r: parseInt(rr, 16) / 255,
    g: parseInt(gg, 16) / 255,
    b: parseInt(bb, 16) / 255,
  };
}

const WHITE: Rgb = { r: 1, g: 1, b: 1 };

// Gallery of the bundled handwriting fonts, each name set in its own face.
// The faces are registered when the gallery opens (never on first load).
function FontGallery({
  value,
  onPick,
}: {
  value: HandwritingFontKey;
  onPick: (key: HandwritingFontKey) => void;
}) {
  const { t } = useLocale();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled(HANDWRITING_FONTS.map((f) => ensureHandwritingFace(f.key))).then(() => {
      if (!cancelled) setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <div
      className={`font-gallery${ready ? " ready" : ""}`}
      role="listbox"
      aria-label={t("handwritingFont")}
      data-testid="font-gallery"
    >
      {HANDWRITING_FONTS.map((f) => (
        <button
          key={f.key}
          type="button"
          role="option"
          aria-selected={f.key === value}
          className={`font-swatch${f.key === value ? " active" : ""}`}
          style={{ fontFamily: fontCss(f.key).fontFamily }}
          title={`${f.label} (${f.license})`}
          onClick={() => {
            onPick(f.key);
          }}
          data-testid={`font-${f.key}`}
        >
          {f.label}
        </button>
      ))}
    </div>
  );
}

type FieldsProps = {
  annotation: Annotation;
  pages: PageEntry[];
  onChange: (next: Annotation) => void;
};

// Reusable property fields for one annotation, rendered inside the expanded
// element row (the persistent right "properties menu" was removed).
export function AnnotationFields({ annotation: a, pages, onChange }: FieldsProps) {
  const { t } = useLocale();
  return (
    <div className="el-fields-inner">
      {(a.type === "text" ||
        a.type === "highlight" ||
        a.type === "underline" ||
        a.type === "strike") && (
        <Row label={t("color")}>
          <input
            type="color"
            value={rgbToHex(a.color)}
            onChange={(e) => {
              onChange({ ...a, color: hexToRgb(e.target.value) });
            }}
          />
        </Row>
      )}

      {(a.type === "line" || a.type === "arrow" || a.type === "ink") && (
        <Row label={t("color")}>
          <input
            type="color"
            value={rgbToHex(a.stroke)}
            onChange={(e) => {
              onChange({ ...a, stroke: hexToRgb(e.target.value) });
            }}
          />
        </Row>
      )}

      {(a.type === "rect" || a.type === "ellipse") && (
        <>
          <Row label={t("stroke")}>
            <input
              type="color"
              value={rgbToHex(a.stroke ?? { r: 0, g: 0, b: 0 })}
              onChange={(e) => {
                onChange({ ...a, stroke: hexToRgb(e.target.value) });
              }}
            />
          </Row>
          <Row label={t("fill")}>
            <input
              type="checkbox"
              checked={a.fill !== null}
              onChange={(e) => {
                onChange({
                  ...a,
                  fill: e.target.checked ? { r: 1, g: 1, b: 1 } : null,
                });
              }}
            />
            {a.fill && (
              <input
                type="color"
                value={rgbToHex(a.fill)}
                onChange={(e) => {
                  onChange({ ...a, fill: hexToRgb(e.target.value) });
                }}
              />
            )}
          </Row>
          <Row label={t("opacity")}>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={a.opacity}
              onChange={(e) => {
                onChange({ ...a, opacity: Number(e.target.value) });
              }}
            />
          </Row>
        </>
      )}

      {(a.type === "rect" ||
        a.type === "ellipse" ||
        a.type === "line" ||
        a.type === "arrow" ||
        a.type === "ink") && (
        <Row label={t("strokeWidth")}>
          <input
            type="number"
            min={1}
            max={40}
            value={a.strokeWidth}
            onChange={(e) => {
              onChange({ ...a, strokeWidth: Number(e.target.value) });
            }}
          />
        </Row>
      )}

      {a.type === "text" && (
        <>
          <Row label={t("text")}>
            <textarea
              rows={3}
              value={a.text}
              onChange={(e) => {
                onChange({ ...a, text: e.target.value });
              }}
              data-testid="text-input"
            />
          </Row>
          <Row label={t("handwriting")}>
            <input
              type="checkbox"
              checked={isHandwritingFont(a.fontFamily)}
              onChange={(e) => {
                onChange({
                  ...a,
                  fontFamily: e.target.checked ? DEFAULT_HANDWRITING_FONT : "Helvetica",
                });
              }}
              data-testid="handwriting-toggle"
            />
          </Row>
          {isHandwritingFont(a.fontFamily) ? (
            <FontGallery
              value={a.fontFamily}
              onPick={(key) => {
                onChange({ ...a, fontFamily: key });
              }}
            />
          ) : (
            <Row label={t("font")}>
              <select
                value={a.fontFamily}
                onChange={(e) => {
                  onChange({
                    ...a,
                    fontFamily: e.target.value as StandardFontKey,
                  });
                }}
                data-testid="font-select"
              >
                {STANDARD_FONTS.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </Row>
          )}
          <Row label={t("fontSize")}>
            <input
              type="number"
              min={6}
              max={96}
              value={a.fontSize}
              onChange={(e) => {
                onChange({ ...a, fontSize: Number(e.target.value) });
              }}
              data-testid="font-size"
            />
          </Row>
          <Row label={t("background")}>
            <input
              type="checkbox"
              checked={a.background !== null}
              onChange={(e) => {
                onChange({ ...a, background: e.target.checked ? WHITE : null });
              }}
              data-testid="text-background"
            />
          </Row>
          <Row label={t("align")}>
            <select
              value={a.align}
              onChange={(e) => {
                onChange({ ...a, align: e.target.value as TextAlign });
              }}
            >
              <option value="left">{t("left")}</option>
              <option value="center">{t("center")}</option>
              <option value="right">{t("right")}</option>
            </select>
          </Row>
        </>
      )}

      {(a.type === "text" || a.type === "image" || a.type === "signature") && (
        <Row label={t("rotation")}>
          <input
            type="number"
            step={90}
            value={a.rotation}
            onChange={(e) => {
              onChange({
                ...a,
                rotation: ((Number(e.target.value) % 360) + 360) % 360,
              });
            }}
          />
        </Row>
      )}

      {a.type === "link" && (
        <>
          <Row label={t("linkType")}>
            <select
              value={a.target.kind}
              onChange={(e) => {
                const kind = e.target.value;
                const target: LinkTarget =
                  kind === "page"
                    ? { kind: "page", value: pages[0]?.id ?? "" }
                    : kind === "email"
                      ? { kind: "email", value: "" }
                      : { kind: "url", value: "https://" };
                onChange({ ...a, target });
              }}
            >
              <option value="url">{t("linkUrl")}</option>
              <option value="email">{t("linkEmail")}</option>
              <option value="page">{t("linkPage")}</option>
            </select>
          </Row>
          <Row label={t("linkTarget")}>
            {a.target.kind === "page" ? (
              <input
                type="number"
                min={1}
                max={pages.length}
                step={1}
                placeholder={t("deletedPage")}
                value={pages.findIndex((p) => p.id === a.target.value) + 1 || ""}
                onChange={(e) => {
                  const n = Math.trunc(Number(e.target.value));
                  const page = pages[Math.max(1, Math.min(pages.length, n)) - 1];
                  if (page) onChange({ ...a, target: { kind: "page", value: page.id } });
                }}
              />
            ) : (
              <input
                type="text"
                data-testid="link-target"
                value={a.target.value}
                onChange={(e) => {
                  if (a.target.kind === "page") return;
                  onChange({ ...a, target: { ...a.target, value: e.target.value } });
                }}
              />
            )}
          </Row>
        </>
      )}

      {a.type === "whiteout" && <div className="note">{t("whiteoutWarning")}</div>}
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      <span className="field-control">{children}</span>
    </label>
  );
}
