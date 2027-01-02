// How much toner each page of a PDF needs, by rendering it the way a printer would see it.
//
// Every page is drawn to a small bitmap with pdfium (WebAssembly, so no binary on the server) and
// its pixels are turned into the coverage of each toner: cyan, magenta, yellow and black, plus
// "dark", the coverage when the page is printed in black and white (everything in black toner).
// Because it measures what gets printed, text, vectors, photos, gradients, transparency and
// scanned pages are all priced on the same footing, and white text or hidden layers cannot hide.
//
// A pixel is split like a laser printer does it: greys and black are black toner only; any other
// colour is cyan, magenta and yellow with the grey part taken out into black (full grey component
// removal). Paper tints and JPEG noise below 4% ink cost nothing.
//
// Never throws. `measurePages` says whether the engine worked; the caller decides what a page that
// could not be measured costs (lib/page-ink.ts).

import type { PDFiumLibrary, PDFiumPage } from "@hyzyla/pdfium/inline";

/** Average coverage of one page, each 0 to 1. */
export type PageInk = { c: number; m: number; y: number; k: number; dark: number };

export type Measured = {
  /** false when the rendering engine itself could not start: nothing was measured. */
  engine: boolean;
  /** One entry per page; null for a page that could not be rendered in time. */
  pages: (PageInk | null)[];
};

/** A whole document gets this long; pages not reached are reported as null. */
export const MEASURE_TIME_BUDGET_MS = 15_000;
/** Pixels rendered per page at most (a Letter page at 72 dpi is 0.49 million). */
export const MAX_PIXELS_PER_PAGE = 1_000_000;
/** Pixels rendered per document at most, so a 200-page file is drawn a little smaller. */
export const MAX_PIXELS_PER_DOCUMENT = 60_000_000;
/** Below this ink a pixel is paper: paper tint, JPEG noise. */
export const PAPER_INK = 0.04;
/** Channels closer together than this (of 1) are one grey. */
export const NEUTRAL_SPREAD = 0.05;

let libPromise: Promise<PDFiumLibrary> | null = null;
function library(): Promise<PDFiumLibrary> {
  if (!libPromise) {
    libPromise = (async () => {
      const { PDFiumLibrary } = await import("@hyzyla/pdfium/inline");
      return PDFiumLibrary.init({ disableBase64Warning: true });
    })();
    libPromise.catch(() => { libPromise = null; }); // try again on the next document
  }
  return libPromise;
}

/** Coverage of one RGBA bitmap. */
export function inkOfBitmap(data: Uint8Array | Uint8ClampedArray, width: number, height: number): PageInk {
  const n = width * height;
  let c = 0, m = 0, y = 0, k = 0, dark = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = data[o] / 255, g = data[o + 1] / 255, b = data[o + 2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = 1 - (0.299 * r + 0.587 * g + 0.114 * b);
    if (d >= PAPER_INK) dark += d;
    if (max - min <= NEUTRAL_SPREAD) {
      const kk = 1 - max;
      if (kk >= PAPER_INK) k += kk;
    } else {
      const kk = 1 - max;
      const span = 1 - kk || 1;
      const cc = (1 - r - kk) / span, mm = (1 - g - kk) / span, yy = (1 - b - kk) / span;
      if (cc >= PAPER_INK) c += cc;
      if (mm >= PAPER_INK) m += mm;
      if (yy >= PAPER_INK) y += yy;
      if (kk >= PAPER_INK) k += kk;
    }
  }
  return n ? { c: c / n, m: m / n, y: y / n, k: k / n, dark: dark / n } : { c: 0, m: 0, y: 0, k: 0, dark: 0 };
}

export async function measurePages(pdf: Uint8Array, pageCount?: number): Promise<Measured> {
  const started = Date.now();
  let lib: PDFiumLibrary;
  try {
    lib = await library();
  } catch (e) {
    console.error("ink-detect: rendering engine failed to start:", e instanceof Error ? e.message : e);
    return { engine: false, pages: Array(pageCount ?? 0).fill(null) };
  }
  let doc: Awaited<ReturnType<PDFiumLibrary["loadDocument"]>> | null = null;
  try {
    doc = await lib.loadDocument(new Uint8Array(pdf));
    const n = doc.getPageCount();
    const total = pageCount ?? n;
    const out: (PageInk | null)[] = Array(total).fill(null);
    const perPage = Math.max(50_000, Math.min(MAX_PIXELS_PER_PAGE, Math.floor(MAX_PIXELS_PER_DOCUMENT / Math.max(1, total))));
    for (let i = 0; i < Math.min(n, total); i++) {
      if (Date.now() - started > MEASURE_TIME_BUDGET_MS) break;
      if (i > 0) await new Promise((r) => setImmediate(r)); // let other requests in between pages: rendering is synchronous
      let page: PDFiumPage | null = null;
      try {
        page = doc.getPage(i);
        const { originalWidth, originalHeight } = page.getOriginalSize();
        if (!(originalWidth > 0 && originalHeight > 0)) continue;
        const scale = Math.min(1, Math.sqrt(perPage / (originalWidth * originalHeight)));
        const r = await page.render({ scale, render: "bitmap" });
        out[i] = inkOfBitmap(r.data, r.width, r.height);
      } catch {
        out[i] = null;
      } finally {
        try { page?.close(); } catch { /* already closed */ }
      }
    }
    return { engine: true, pages: out };
  } catch {
    // The file would not open: the engine is fine, this document is not.
    return { engine: true, pages: Array(pageCount ?? 0).fill(null) };
  } finally {
    try { doc?.destroy(); } catch { /* ignore */ }
  }
}
