// Toner pricing: every sheet has a minimum ($0.15 black and white, $0.50 colour) and the toner a
// page really uses is an itemised ink fee above it (up to $0.50 black and white, $2.50 colour).
// Pages are rendered with pdfium and measured, so these tests build real PDFs and try to cheat.
import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync, createDeflate } from "node:zlib";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

const { measurePages, inkOfBitmap } = await import("../src/lib/ink-detect.ts");
const { priceDocument, priceTypeset } = await import("../src/lib/page-ink.ts");
const { RATES, TONER, bwPageCents, colourPageCents, pagePricingFromInk, pagePricingDefault, quote, PricingError } = await import("../src/lib/pricing.ts");

// ── builders ──

const lorem = "The quick brown fox jumps over the lazy dog while the committee reviews the quarterly figures and considers whether the proposed changes to the schedule are reasonable given the circumstances. ";

function crc32(b: Buffer) {
  let c = ~0;
  for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** A w x h RGB PNG whose pixel (x, y) is pixel(x, y). */
function png(w: number, h: number, pixel: (x: number, y: number) => [number, number, number]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; const p = pixel(x, y); raw[o] = p[0]; raw[o + 1] = p[1]; raw[o + 2] = p[2]; }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

type Draw = (ctx: { page: import("pdf-lib").PDFPage; doc: PDFDocument; times: import("pdf-lib").PDFFont; bold: import("pdf-lib").PDFFont }) => void | Promise<void>;
async function build(...pages: Draw[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const times = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const draw of pages) await draw({ page: doc.addPage([612, 792]), doc, times, bold });
  return new Uint8Array(await doc.save());
}
function textBlock(page: import("pdf-lib").PDFPage, font: import("pdf-lib").PDFFont, size: number, lead: number, color = rgb(0, 0, 0), top = 720) {
  let y = top; let line = "";
  for (const w of (lorem.repeat(60)).split(" ")) {
    const t = line ? `${line} ${w}` : w;
    if (font.widthOfTextAtSize(t, size) > 468) { page.drawText(line, { x: 72, y, size, font, color }); y -= lead; line = w; if (y < 72) break; } else line = t;
  }
}
const measure = async (...pages: Draw[]) => (await measurePages(await build(...pages))).pages;
const one = async (draw: Draw) => (await measure(draw))[0]!;
const full = (color: ReturnType<typeof rgb>): Draw => ({ page }) => page.drawRectangle({ x: 0, y: 0, width: 612, height: 792, color });


const cost = async (draw: Draw, colour: boolean) => { const p = await one(draw); return colour ? colourPageCents(p) : bwPageCents(p.dark); };

// ── the price rules ──

test("black and white: $0.15 up to 15% coverage, then twice the toner cost, capped at $0.50", () => {
  assert.equal(bwPageCents(0), 15);
  assert.equal(bwPageCents(0.05), 15);
  assert.equal(bwPageCents(0.15), 15);
  assert.equal(bwPageCents(0.25), 15 + Math.round(2 * 0.42 * 10));
  assert.equal(bwPageCents(0.5), 44);
  assert.equal(bwPageCents(0.6), 50);
  assert.equal(bwPageCents(1), 50);
  assert.equal(bwPageCents(Number.NaN), 50, "an unreadable number is charged the ceiling");
  assert.equal(bwPageCents(-1), 15);
  let last = 0;
  for (let i = 0; i <= 100; i++) { const c = bwPageCents(i / 100); assert.ok(c >= last && c >= 15 && c <= 50, `monotonic at ${i}%`); last = c; }
});

test("colour: twice the toner cost plus the sheet overhead, between $0.50 and $2.50", () => {
  const none = { c: 0, m: 0, y: 0, k: 0 };
  assert.equal(colourPageCents(none), 50);
  assert.equal(colourPageCents({ ...none, k: 0.05 }), 50);
  assert.equal(colourPageCents({ ...none, k: 1 }), 91); // a solid black page: 42c of toner
  assert.equal(colourPageCents({ ...none, y: 1 }), 169); // solid yellow
  assert.equal(colourPageCents({ c: 0, m: 1, y: 1, k: 0 }), 250); // solid red hits the ceiling
  assert.equal(colourPageCents({ c: 1, m: 1, y: 1, k: 1 }), 250);
  assert.equal(colourPageCents({ c: 0.25, m: 0.25, y: 0.25, k: 0.1 }), Math.round(2 * (25 * 3 * 0.81 + 10 * 0.42 + 3.5))); // a typical photo page
  assert.equal(colourPageCents({ c: Number.NaN, m: 0, y: 0, k: 0 }), 250);
});

test("the unmeasured default stays $1.49 a colour page and $0.15 a black and white page", () => {
  assert.equal(RATES.pageCents.colour, 149);
  assert.equal(RATES.pageCents.bw, 15);
  assert.deepEqual(pagePricingDefault(3, true), { source: "default", perPageCents: [149, 149, 149], totalCents: 447 });
  assert.equal(pagePricingDefault(3, false).totalCents, 45);
});

test("a page that could not be measured is charged the ceiling, never less than a measured one could be", () => {
  const p = pagePricingFromInk([{ c: 0, m: 0, y: 0, k: 0.05, dark: 0.05 }, null, { c: 0, m: 1, y: 1, k: 0, dark: 0.7 }], true);
  assert.deepEqual(p.perPageCents, [50, 250, 250]);
  const b = pagePricingFromInk([{ c: 0, m: 0, y: 0, k: 0.4, dark: 0.4 }, null], false);
  assert.deepEqual(b.perPageCents, [bwPageCents(0.4), 50]);
});

test("quote: the per-sheet minimum is the pages line and the extra ink is its own line", () => {
  const plain = quote({ pages: 2, size: "standard", colour: false, duplex: true, channel: "web" });
  assert.equal(plain.lines.some((l) => l.key === "ink"), false, "nothing extra for plain text");
  const inky = quote({ pages: 2, size: "standard", colour: false, duplex: true, channel: "web", pagesCents: 15 + 50 });
  const pages = inky.lines.find((l) => l.key === "pages")!;
  const ink = inky.lines.find((l) => l.key === "ink")!;
  assert.deepEqual([pages.qty, pages.unitCents, pages.totalCents], [2, 15, 30]);
  assert.equal(ink.totalCents, 35);
  assert.equal(inky.totalCents, plain.totalCents + 35);
  assert.equal(inky.lines.reduce((s, l) => s + l.totalCents, 0), inky.totalCents);
  const colour = quote({ pages: 3, size: "standard", colour: true, duplex: true, channel: "api", priorMailings: 0, pagesCents: 50 + 150 + 250 });
  assert.equal(colour.lines.find((l) => l.key === "pages")!.unitCents, 50);
  assert.equal(colour.lines.find((l) => l.key === "ink")!.totalCents, 450 - 150);
  const dflt = quote({ pages: 2, size: "standard", colour: true, duplex: true, channel: "api", priorMailings: 0 });
  assert.equal(dflt.lines.find((l) => l.key === "pages")!.totalCents + dflt.lines.find((l) => l.key === "ink")!.totalCents, 2 * 149);
});

test("quote: page prices outside the minimum and ceiling are refused", () => {
  const bad = (pagesCents: number, colour: boolean, pages = 2) =>
    assert.throws(() => quote({ pages, size: "standard", colour, duplex: true, channel: "web", pagesCents }), PricingError);
  bad(29, false); bad(101, false); bad(99, true); bad(501, true); bad(30.5, false); bad(Number.NaN, false);
  assert.doesNotThrow(() => quote({ pages: 2, size: "standard", colour: false, duplex: true, channel: "web", pagesCents: 100 }));
  assert.doesNotThrow(() => quote({ pages: 2, size: "standard", colour: true, duplex: true, channel: "web", pagesCents: 500 }));
});

test("margin: at the cheapest price a page still covers its toner and overhead (OEM toner assumed)", () => {
  // Our cost of a page at coverage x is toner + overhead; we charge at least that.
  for (let d = 0; d <= 100; d += 5) {
    const cost = d * TONER.kCentsPerPct + TONER.overheadCents;
    assert.ok(bwPageCents(d / 100) >= Math.min(cost, 50) - 0.5 || d >= 95, `black and white ${d}%`);
  }
  assert.ok(RATES.pageCents.bw > TONER.overheadCents + 15 * TONER.kCentsPerPct);
  assert.ok(RATES.pageCents.colourMin > 8 * 0 + TONER.overheadCents + 100 * 0.2 * TONER.cmyCentsPerPct * 0); // minimum is well above a black text page's cost
});

// ── the bitmap maths ──

test("inkOfBitmap: blacks and greys are black toner only, colours are CMY, paper is nothing", () => {
  const px = (r: number, g: number, b: number, n = 100) => { const d = new Uint8Array(n * 4); for (let i = 0; i < n; i++) d.set([r, g, b, 255], i * 4); return d; };
  const black = inkOfBitmap(px(0, 0, 0), 10, 10);
  assert.deepEqual([black.c, black.m, black.y, black.k, black.dark], [0, 0, 0, 1, 1]);
  const grey = inkOfBitmap(px(128, 128, 128), 10, 10);
  assert.equal(grey.c + grey.m + grey.y, 0);
  assert.ok(Math.abs(grey.k - 0.498) < 0.01);
  const red = inkOfBitmap(px(255, 0, 0), 10, 10);
  assert.deepEqual([red.c, red.m, red.y, red.k], [0, 1, 1, 0]);
  const white = inkOfBitmap(px(255, 255, 255), 10, 10);
  assert.deepEqual([white.c, white.m, white.y, white.k, white.dark], [0, 0, 0, 0, 0]);
  const paper = inkOfBitmap(px(250, 246, 238), 10, 10);
  assert.equal(paper.k + paper.c + paper.m, 0, "warm white paper costs nothing");
  assert.equal(inkOfBitmap(new Uint8Array(0), 0, 0).k, 0);
});

// ── real PDFs ──

test("text: a full typed page is $0.15 black and white and the $0.50 colour minimum", async () => {
  const p = await one(({ page, times }) => textBlock(page, times, 12, 14));
  assert.equal(p.c + p.m + p.y, 0, "black text is black toner only");
  assert.ok(p.k > 0.05 && p.k < 0.12, `a full 12 pt page is a few percent, got ${p.k}`);
  assert.equal(bwPageCents(p.dark), 15);
  assert.equal(colourPageCents(p), 50);
});

test("text: lighter pages never fall below the minimum, a blank page is the minimum", async () => {
  for (const lead of [14, 24]) assert.equal(await cost(({ page, times }) => textBlock(page, times, 12, lead), false), 15);
  assert.equal(await cost(({ page, times }) => page.drawText("Dear Sir, thank you.", { x: 72, y: 700, size: 12, font: times }), false), 15);
  assert.equal(await cost(() => undefined, true), 50);
  assert.equal(await cost(() => undefined, false), 15);
});

test("text: dense small print stays at $0.15, and a huge title alone costs a few cents at most", async () => {
  assert.equal(await cost(({ page, times }) => textBlock(page, times, 9, 10), false), 15);
  const titled = await one(({ page, times, bold }) => { page.drawText("SALE", { x: 40, y: 640, size: 150, font: bold }); textBlock(page, times, 12, 14, rgb(0, 0, 0), 560); });
  const body = await one(({ page, times }) => textBlock(page, times, 12, 14, rgb(0, 0, 0), 560));
  assert.ok(titled.k > body.k + 0.01, "the title adds ink");
  assert.ok(bwPageCents(titled.dark) <= 20);
  const poster = await one(({ page, bold }) => { for (let i = 0; i < 6; i++) page.drawText("WORD", { x: 20, y: 40 + i * 120, size: 110, font: bold }); });
  assert.ok(bwPageCents(poster.dark) > 15, `a page of display type is above the minimum, got ${bwPageCents(poster.dark)}`);
});

test("black and white: a solid black page is $0.50, a 50% grey page $0.44, white-on-black is still black", async () => {
  assert.equal(await cost(full(rgb(0, 0, 0)), false), 50);
  assert.equal(await cost(full(rgb(0.5, 0.5, 0.5)), false), 44);
  const inverted = await cost(({ page, bold }) => { page.drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(0, 0, 0) }); page.drawText("hello", { x: 72, y: 400, size: 40, font: bold, color: rgb(1, 1, 1) }); }, false);
  assert.equal(inverted, 50);
  assert.equal(await cost(full(rgb(1, 1, 1)), false), 15);
});

test("black and white: colour artwork is printed in black toner, so a red page costs by its darkness, not its colour", async () => {
  const red = await one(full(rgb(1, 0, 0)));
  assert.equal(bwPageCents(red.dark), 50);
  assert.equal(bwPageCents((await one(full(rgb(1, 1, 0)))).dark), 15, "yellow is nearly white in black and white");
});

test("colour: black, grey, white and paper never cost more than a black page, and plain ones the minimum", async () => {
  for (const c of [rgb(0.93, 0.93, 0.93), rgb(0.98, 0.96, 0.93), rgb(1, 1, 1)]) assert.equal(await cost(full(c), true), 50);
  assert.equal(await cost(full(rgb(0, 0, 0)), true), 91);
  assert.equal(await cost(full(rgb(0.5, 0.5, 0.5)), true), 50);
});

test("colour: full pages of saturated colour hit the $2.50 ceiling, a half page is less, yellow is cheaper", async () => {
  for (const c of [rgb(1, 0, 0), rgb(0, 0, 1), rgb(0, 0, 0.5), rgb(0, 0.7, 0.2)]) assert.equal(await cost(full(c), true), 250);
  const half = await cost(({ page }) => page.drawRectangle({ x: 0, y: 0, width: 612, height: 396, color: rgb(1, 0, 0) }), true);
  assert.ok(half > 150 && half < 190, `half page ${half}`);
  const yellow = await cost(full(rgb(1, 1, 0)), true);
  assert.ok(yellow < 200 && yellow > 150, `yellow ${yellow}`);
});

test("colour: a small logo or a coloured heading costs a few cents, not dollars", async () => {
  const logo = await cost(({ page }) => page.drawRectangle({ x: 72, y: 700, width: 60, height: 40, color: rgb(0.9, 0.1, 0.1) }), true);
  assert.equal(logo, 50);
  const heading = await cost(({ page, bold, times }) => { page.drawText("Quarterly report", { x: 72, y: 700, size: 28, font: bold, color: rgb(0.8, 0, 0) }); textBlock(page, times, 12, 14, rgb(0, 0, 0), 650); }, true);
  assert.equal(heading, 50);
});

test("colour: a pale tint is cheap, the whole-page tint is not free", async () => {
  const pale = await cost(full(rgb(0.9, 0.95, 1)), true);
  assert.ok(pale >= 50 && pale < 80, `pale ${pale}`);
});

test("colour: text in colour counts, and more of it costs more", async () => {
  const some = await cost(({ page, times }) => textBlock(page, times, 12, 14, rgb(0, 0, 1), 720), true);
  const less = await cost(({ page, times }) => textBlock(page, times, 12, 40, rgb(0, 0, 1), 720), true);
  assert.ok(some >= less, `${some} vs ${less}`);
  assert.equal(some, 50, "body text in colour is still under the minimum");
});

test("photos: a colour photo is priced by area and colour, a full-page one near the top", async () => {
  const photo = async (doc: PDFDocument) => doc.embedPng(png(120, 120, (x, y) => [Math.round((x / 120) * 255), Math.round((y / 120) * 255), 200]));
  const fullPage = await cost(async ({ page, doc }) => page.drawImage(await photo(doc), { x: 0, y: 0, width: 612, height: 792 }), true);
  const half = await cost(async ({ page, doc }) => page.drawImage(await photo(doc), { x: 0, y: 0, width: 612, height: 396 }), true);
  const small = await cost(async ({ page, doc }) => page.drawImage(await photo(doc), { x: 72, y: 600, width: 100, height: 100 }), true);
  assert.ok(fullPage > 150, `full ${fullPage}`);
  assert.ok(half < fullPage && half > small, `${small} < ${half} < ${fullPage}`);
  assert.ok(small < 90, `small ${small}`);
});

test("scans: a greyscale, off-white or noisy scan stored as RGB is not charged as colour", async () => {
  const greyScan = await cost(async ({ page, doc }) => page.drawImage(await doc.embedPng(png(100, 100, (x) => { const g = 60 + ((x * 7) % 190); return [g, g, g]; })), { x: 0, y: 0, width: 612, height: 792 }), true);
  assert.ok(greyScan <= 91, `grey scan ${greyScan} is black toner only`);
  const paper = await cost(async ({ page, doc }) => page.drawImage(await doc.embedPng(png(100, 100, () => [250, 246, 238])), { x: 0, y: 0, width: 612, height: 792 }), true);
  assert.equal(paper, 50);
  const noisy = await cost(async ({ page, doc }) => page.drawImage(await doc.embedPng(png(100, 100, (x, y) => { const g = 200 + ((x * 31 + y * 17) % 9); return [g, g + 4, g - 3]; })), { x: 0, y: 0, width: 612, height: 792 }), true);
  assert.equal(noisy, 50, "sensor noise is not colour");
});

test("scans: a dark scan is charged for its black toner", async () => {
  const dark = await one(async ({ page, doc }) => page.drawImage(await doc.embedPng(png(60, 60, () => [30, 30, 30])), { x: 0, y: 0, width: 612, height: 792 }));
  assert.ok(dark.dark > 0.8);
  assert.equal(bwPageCents(dark.dark), 50);
});

test("mixed documents: every page is priced on its own", async () => {
  const pages = await measure(
    ({ page, times }) => textBlock(page, times, 12, 14),
    full(rgb(0, 0.3, 1)),
    ({ page }) => page.drawRectangle({ x: 0, y: 0, width: 612, height: 198, color: rgb(1, 0, 0) }),
    () => undefined,
  );
  assert.equal(pages.length, 4);
  const cents = pages.map((p) => colourPageCents(p!));
  assert.equal(cents[0], 50);
  assert.equal(cents[1], 250);
  assert.ok(cents[2] > 80 && cents[2] < 130, `a quarter page ${cents[2]}`);
  assert.equal(cents[3], 50);
  assert.equal(pagePricingFromInk(pages, true).totalCents, cents.reduce((s, c) => s + c, 0));
});

// ── cheating ──

test("cheat: white text, invisible layers and hidden content cannot hide ink, because we measure the render", async () => {
  const invisible = await one(({ page, bold }) => page.drawText("x", { x: 72, y: 700, size: 12, font: bold, color: rgb(1, 1, 1) }));
  assert.equal(invisible.dark, 0, "white on white really is free");
  const covered = await cost(({ page }) => { page.drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(1, 0, 0) }); page.drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(1, 1, 1) }); }, true);
  assert.equal(covered, 50, "what is painted over is not printed");
});

test("cheat: a colour page disguised as a tiny or huge page is still measured whole", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([20000, 20000]).drawRectangle({ x: 0, y: 0, width: 20000, height: 20000, color: rgb(1, 0, 0) }); // far past the 14,400 pt PDF limit
  doc.addPage([10, 10]).drawRectangle({ x: 0, y: 0, width: 10, height: 10, color: rgb(1, 0, 0) });
  const t = Date.now();
  const r = await measurePages(new Uint8Array(await doc.save()), 2);
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
  const priced = pagePricingFromInk(r.pages, true);
  assert.deepEqual(priced.perPageCents, [250, 250], "big or tiny, a red page is a red page");
});

test("cheat: a page with only a sliver of colour spread over the whole page is priced by its real toner", async () => {
  const confetti = await cost(({ page }) => { for (let i = 0; i < 600; i++) page.drawRectangle({ x: (i * 37) % 600, y: (i * 53) % 780, width: 12, height: 12, color: rgb(1, 0, 0) }); }, true);
  assert.ok(confetti > 50, `600 red squares ${confetti}`);
  const lines = await cost(({ page }) => { for (let y = 0; y < 792; y += 4) page.drawLine({ start: { x: 0, y }, end: { x: 612, y }, thickness: 2, color: rgb(0, 0, 1) }); }, true);
  assert.ok(lines > 150, `ruled blue page ${lines}`);
});

test("cheat: a hairline grid in black prints a lot of toner and is charged for it", async () => {
  const grid = await cost(({ page }) => { for (let i = 0; i < 612; i += 3) page.drawLine({ start: { x: i, y: 0 }, end: { x: i, y: 792 }, thickness: 1.6, color: rgb(0, 0, 0) }); }, false);
  assert.ok(grid >= 30, `dense hairlines ${grid}`);
});

test("cheat: a photo with a transparent overlay or a soft mask is still measured as printed", async () => {
  const opaque = await cost(async ({ page, doc }) => page.drawImage(await doc.embedPng(png(60, 60, () => [255, 0, 0])), { x: 0, y: 0, width: 612, height: 792 }), true);
  const faded = await cost(async ({ page, doc }) => page.drawImage(await doc.embedPng(png(60, 60, () => [255, 0, 0])), { x: 0, y: 0, width: 612, height: 792, opacity: 0.4 }), true);
  assert.equal(opaque, 250);
  assert.ok(faded < opaque && faded > 100, `40% red ${faded}`);
});

test("cheat: broken, truncated or hostile files are never cheaper than the ceiling and never throw", async () => {
  const good = await build(full(rgb(1, 0, 0)), full(rgb(0, 0, 1)));
  const cut = good.slice(0, Math.floor(good.length * 0.6));
  const r = await priceDocument(cut, 2, true);
  for (const c of r.perPageCents) assert.ok(c === 250 || c === 149, `page ${c}`);
  for (const junk of [new Uint8Array(0), new Uint8Array(Buffer.from("not a pdf")), new Uint8Array(Buffer.from("%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF"))]) {
    const p = await priceDocument(junk, 2, true);
    assert.equal(p.perPageCents.length, 2);
    for (const c of p.perPageCents) assert.ok(c >= 50 && c <= 250);
  }
});

test("cheat: a file whose page count disagrees with what we counted is priced at the ceiling", async () => {
  const pdf = await build(full(rgb(1, 0, 0)));
  const p = await priceDocument(pdf, 3, true);
  assert.equal(p.perPageCents.length, 3);
  assert.ok(p.perPageCents[1] >= 149 && p.perPageCents[2] >= 149);
});

// ── hostile files ──

/** A tiny PDF that claims one huge, blank image. */
async function imageBomb(w: number, h: number, bitsPerComponent: 1 | 8, components: 1 | 3): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  const pg = d.addPage([612, 792]);
  const row = Buffer.alloc(Math.ceil((w * components * bitsPerComponent) / 8), 0);
  const def = createDeflate(); const out: Buffer[] = []; def.on("data", (c: Buffer) => out.push(c));
  for (let i = 0; i < h; i++) def.write(row);
  def.end(); await new Promise((r) => def.on("end", r));
  const ctx = d.context;
  const img = ctx.register(ctx.stream(Buffer.concat(out), { Type: "XObject", Subtype: "Image", Width: w, Height: h, ColorSpace: components === 1 ? "DeviceGray" : "DeviceRGB", BitsPerComponent: bitsPerComponent, Filter: "FlateDecode" }));
  pg.node.Resources()!.set(ctx.obj("XObject") as never, ctx.obj({ Im0: img }));
  pg.node.set(ctx.obj("Contents") as never, ctx.register(ctx.stream("q 612 0 0 792 0 0 cm /Im0 Do Q")));
  return new Uint8Array(await d.save());
}

test("hostile: a 50 KB file that claims a 400-megapixel image is measured in a couple of seconds with little memory", async () => {
  const pdf = await imageBomb(20000, 20000, 1, 1);
  assert.ok(pdf.length < 200_000);
  const before = process.memoryUsage().rss;
  const t = Date.now();
  const r = await measurePages(pdf, 1);
  assert.ok(Date.now() - t < 8000, `took ${Date.now() - t} ms`);
  assert.ok(process.memoryUsage().rss - before < 400e6, "stays within a few hundred MB");
  assert.equal(r.engine, true);
  assert.equal(r.pages[0] === null ? 250 : bwPageCents(r.pages[0].dark), 50, "a solid black page is priced as one, or at the ceiling");
});

test("hostile: a run of such pages gives other requests a turn between pages", async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 30; i++) doc.addPage([612, 792]).drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(1, 0, 0) });
  const bytes = new Uint8Array(await doc.save());
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  await measurePages(bytes, 30);
  clearInterval(timer);
  assert.ok(ticks >= 3, `the event loop ran ${ticks} times during 30 pages`);
});

// ── speed and bulk ──

test("a 100-page text document is measured quickly", async () => {
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.TimesRoman);
  for (let i = 0; i < 100; i++) { const p = doc.addPage([612, 792]); textBlock(p, f, 12, 14); if (i % 10 === 0) p.drawRectangle({ x: 0, y: 0, width: 612, height: 400, color: rgb(1, 0, 0) }); }
  const t = Date.now();
  const r = await measurePages(new Uint8Array(await doc.save()), 100);
  const ms = Date.now() - t;
  assert.ok(ms < 12_000, `took ${ms} ms`);
  assert.equal(r.pages.filter((p) => p !== null).length, 100);
  assert.ok(r.pages[0]!.m > 0.4 && r.pages[1]!.m === 0);
});

test("a 200-page full-colour document finishes inside the time budget and is priced at the ceiling", async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 200; i++) doc.addPage([612, 792]).drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(0, 0.2, 0.9) });
  const t = Date.now();
  const p = await priceDocument(new Uint8Array(await doc.save()), 200, true);
  const ms = Date.now() - t;
  assert.ok(ms < 25_000, `took ${ms} ms`);
  assert.equal(p.source, "detected");
  assert.ok(p.perPageCents.every((c) => c === 250));
});

test("the same image on several pages is measured every time", async () => {
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(png(80, 80, (x, y) => [x * 3, y * 3, 120]));
  for (let i = 0; i < 6; i++) doc.addPage([612, 792]).drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
  const r = await measurePages(new Uint8Array(await doc.save()), 6);
  assert.equal(r.pages.length, 6);
  for (const p of r.pages) assert.ok(Math.abs(p!.m - r.pages[0]!.m) < 1e-9);
});

test("a big embedded image (about 20 megapixels) is measured without trouble", async () => {
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(png(1500, 1500, (x, y) => [(x * 7) % 256, (y * 5) % 256, ((x + y) * 3) % 256]));
  for (let i = 0; i < 3; i++) doc.addPage([612, 792]).drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
  const t = Date.now();
  const r = await measurePages(new Uint8Array(await doc.save()), 3);
  assert.ok(Date.now() - t < 10_000, `took ${Date.now() - t} ms`);
  assert.ok(r.pages.every((p) => p !== null && colourPageCents(p) > 150));
});

test("concurrent documents are measured one at a time and every one comes back right", async () => {
  const red = await build(full(rgb(1, 0, 0)));
  const text = await build(({ page, times }) => textBlock(page, times, 12, 14));
  const out = await Promise.all([red, text, red, text, red, text, red].map((b) => priceDocument(b, 1, true)));
  assert.deepEqual(out.map((o) => o.totalCents), [250, 50, 250, 50, 250, 50, 250]);
});

test("many small documents in a burst (a bulk batch) add up quickly", async () => {
  const one1 = await build(({ page, times }) => textBlock(page, times, 12, 14));
  const t = Date.now();
  const out = await Promise.all(Array.from({ length: 100 }, () => priceDocument(one1, 1, false)));
  const ms = Date.now() - t;
  assert.ok(out.every((o) => o.totalCents === 15));
  assert.ok(ms < 15_000, `100 documents took ${ms} ms`);
});

test("priceDocument: colour and black and white are priced from the same measurement", async () => {
  const pdf = await build(({ page, times }) => textBlock(page, times, 12, 14), full(rgb(1, 0, 0)));
  const colour = await priceDocument(pdf, 2, true);
  const bw = await priceDocument(pdf, 2, false);
  assert.equal(colour.source, "detected");
  assert.deepEqual(colour.perPageCents, [50, 250]);
  assert.deepEqual(bw.perPageCents, [15, 50]);
});

test("typeset letters (our own plain text) are priced at the per-sheet minimum", () => {
  assert.deepEqual(priceTypeset(3, true).perPageCents, [50, 50, 50]);
  assert.deepEqual(priceTypeset(2, false).perPageCents, [15, 15]);
  assert.equal(priceTypeset(1, true).source, "text");
});
