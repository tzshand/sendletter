// Prices a PDF's pages by the toner they use (see lib/pricing.ts and lib/ink-detect.ts).
// Never throws and never refuses an order.
//   - the rendering engine cannot start (our fault): the flat default per page, logged;
//   - the document is measured: each page at its own price;
//   - a page that could not be measured (unreadable, or out of time): the ceiling.

import { createHash } from "node:crypto";
import { measurePages, type Measured } from "./ink-detect";
import { inkPricingOn, pagePricingDefault, pagePricingFromInk, type PagePricing } from "./pricing";

// Rendering is CPU-bound: one document at a time per instance keeps a burst of big PDFs from
// starving the server and from holding many bitmaps in memory at once.
let tail: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn, fn);
  tail = run.catch(() => undefined);
  return run;
}

// The same file is often measured more than once (a batch is priced up front and again as it is
// created; one letter is sent to many people), so recent measurements are kept by content hash.
// Only successful measurements are kept: a failure is tried again.
const CACHE_MAX = 64;
const cache = new Map<string, Measured>();

async function measureCached(pdf: Uint8Array, pages: number): Promise<Measured> {
  const key = `${createHash("sha256").update(pdf).digest("hex")}:${pages}`;
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
  const m = await exclusive(() => measurePages(pdf, pages));
  if (m.engine && m.pages.length === pages && m.pages.every((p) => p !== null)) {
    cache.set(key, m);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  return m;
}

/** Price the pages of an uploaded or staged PDF. */
export async function priceDocument(pdf: Uint8Array, pages: number, colour: boolean): Promise<PagePricing> {
  if (!inkPricingOn()) return pagePricingDefault(pages, colour); // flat prices: nothing to measure
  try {
    const m = await measureCached(pdf, pages);
    if (!m.engine || m.pages.length !== pages) return pagePricingDefault(pages, colour);
    return pagePricingFromInk(m.pages, colour, "detected");
  } catch (e) {
    console.error("page-ink: measuring failed:", e instanceof Error ? e.message : e);
    return pagePricingDefault(pages, colour);
  }
}

/** A letter we typeset ourselves from plain text: black type, priced at the per-sheet minimum. */
export function priceTypeset(pages: number, colour: boolean): PagePricing {
  return pagePricingFromInk(Array(pages).fill({ c: 0, m: 0, y: 0, k: 0.05, dark: 0.05 }), colour, "text");
}
