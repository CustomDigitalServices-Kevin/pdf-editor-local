# PDF editor local

Comment fonctionne l'outil : [article en français](https://www.custom-digital-services.com/blog/editeur-pdf-navigateur-pdf-lib/?utm_source=github&utm_medium=readme&utm_campaign=pdf-editor-local) · How it works: [English article](https://www.custom-digital-services.com/en-us/blog/editeur-pdf-navigateur-pdf-lib/?utm_source=github&utm_medium=readme&utm_campaign=pdf-editor-local)

Edit PDF files 100% in your browser. No upload, no server, GDPR-friendly by design: your files never leave your device.

Free tool by [Custom Digital Services](https://custom-digital-services.com). Replicates the editing features of online PDF editors (add text, shapes, images, highlights, drawings, signatures, fill forms, links, manage pages) without sending anything to a server.

## Features

- **Text** — add text boxes (standard PDF fonts, size, colour, alignment). Type into the dotted "write here" lines of a form and the box snaps onto them, hides the dots and copies the neighbouring text's font, size and colour. An optional handwriting mode offers ten bundled cursive fonts, embedded (subset) in the exported PDF.
- **Shapes** — rectangle, ellipse, line, arrow
- **Images** — import PNG/JPEG, resize
- **Markup** — highlight, underline, strikethrough
- **Freehand** — pen drawing
- **Whiteout** — cover an area
- **Signatures** — draw a signature and place it
- **Forms** — fill existing AcroForm fields (engine; UI surfacing planned)
- **Links** to URLs, email addresses or pages. Links added in the editor follow reordered pages, including after reopening the exported PDF. Export skips links to deleted pages and displays a warning. Named destinations in other PDFs are outside this guarantee.
- **Pages** can be inserted, deleted, rotated, reordered or merged from another PDF. Imported pages keep their original rotation. When you delete a page, the editor tries to remove images used only on deleted pages. If it cannot determine which images are still used, the download continues and an old signature may remain in the file.

Bilingual UI (FR/EN), offline PWA, strict Content-Security-Policy (`connect-src 'self'` technically enforces the no-upload promise).

## Editing / Édition

Text wraps to the box width, including long words. The box grows as you type. Once you finish editing, the preview and export use the same PDF glyph widths to break lines. If text extends beyond the visible page, the editor asks before downloading. Cancel to move or resize the box. Rotating a page moves and turns its annotations with it. If the selected font cannot write a character, the editor lists the affected characters before download and suggests a handwriting font only if it covers the text.

To place an element, pick a tool, tab to a page and press Enter. Select an existing element in the Elements panel. Use the arrow keys to move it, Shift with an arrow for a larger step, and Delete to remove it. Escape closes the signature dialog.

Le texte revient à la ligne dans son cadre, même au milieu d’un mot trop long. Le cadre grandit pendant la saisie. Une fois la saisie terminée, l’aperçu et l’export calculent les retours à la ligne avec les mêmes largeurs de caractères du PDF. Si du texte dépasse de la page visible, l’éditeur demande confirmation avant le téléchargement. Annulez pour déplacer ou redimensionner le cadre. Quand une page pivote, les annotations suivent sa rotation et restent en place sur le document. L’éditeur signale les caractères que la police choisie ne peut pas écrire et propose une police manuscrite uniquement si elle couvre le texte.

Les pages fusionnées gardent leur orientation. Les liens internes ajoutés dans l’éditeur suivent les pages déplacées, même après réouverture du PDF exporté. Si une page cible est supprimée, l’export omet les liens concernés et le signale. Cette garantie ne couvre pas les destinations nommées d’autres PDF.

Quand vous supprimez une page, l’éditeur essaie de retirer les images utilisées uniquement sur les pages supprimées. S’il ne peut pas déterminer quelles images restent utilisées, le téléchargement continue et une ancienne signature peut subsister dans le fichier.

Pour placer un élément, choisissez un outil, sélectionnez une page avec Tabulation et appuyez sur Entrée. Pour sélectionner un élément existant, utilisez le panneau Éléments. Déplacez-le avec les flèches, maintenez Maj pour un déplacement plus grand et utilisez Suppr pour le supprimer. Échap ferme la fenêtre de signature.

## Not in scope (v1)

- Editing text already present in the source PDF (extraction + re-layout is unreliable even in commercial tools)
- Creating new form fields (only filling existing ones)
- Secure redaction — whiteout hides visually but does not remove the underlying text (same behaviour as Sejda; stated in the UI)
- OCR of scanned documents
- Snapping onto dotted lines drawn as vectors (only dot/underscore _characters_ are detected)
- Variable handwriting fonts (fontkit cannot subset `fvar` tables): the bundled ten are static TTF

## Stack

- Vite 7 + React 19 + TypeScript (strict)
- [`pdfjs-dist`](https://github.com/mozilla/pdf.js) for rendering
- [`@cantoo/pdf-lib`](https://github.com/cantoo-scribe/pdf-lib) for export/baking (maintained fork of pdf-lib)
- [`@pdf-lib/fontkit`](https://github.com/Hopding/fontkit) for embedding the handwriting fonts (loaded lazily)
- Ten handwriting fonts from [Google Fonts](https://github.com/google/fonts) (OFL 1.1 / Apache 2.0, see [`src/fonts/LICENSES.md`](src/fonts/LICENSES.md))
- Vitest (unit) + Playwright (end-to-end)

## Architecture

Three layers:

1. **Render** (`src/engines/pdf/render.ts`) — pdf.js draws each page to a canvas.
2. **Overlay** (`src/ui`) — a DOM/SVG layer stores annotations in view points and handles create/select/move/resize, with no shape library.
3. **Export** (`src/core`) — `@cantoo/pdf-lib` bakes annotations onto the page and saves. The identity page plan mutates the original document (keeping the interactive form); a changed plan rebuilds via `copyPages`.

The overlay↔PDF coordinate conversion (top-left px ↔ bottom-left points, page rotation) lives in `src/core/coords.ts` and is fully unit-tested.

## Development

```bash
npm install
npm run dev          # dev server
npm run typecheck    # tsc --noEmit (strict)
npm run lint         # eslint
npm test             # Vitest unit tests
npm run build        # tsc + vite build (production, PWA)
npm run test:e2e     # Playwright end-to-end (needs a build)
```

## License

MIT

## About

Built and maintained by [Kevin Tomas](https://www.custom-digital-services.com/?utm_source=github&utm_medium=readme&utm_campaign=pdf-editor-local), freelance Power Platform and Microsoft AI consultant (Custom Digital Services).
Try it online: [www.custom-digital-services.com/outils/pdf-editor](https://www.custom-digital-services.com/outils/pdf-editor/?utm_source=github&utm_medium=readme&utm_campaign=pdf-editor-local). More free tools: [www.custom-digital-services.com/outils](https://www.custom-digital-services.com/outils/?utm_source=github&utm_medium=readme&utm_campaign=pdf-editor-local)
