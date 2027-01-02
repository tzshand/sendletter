// The print-shop setting: flat prices, $0.15 a black and white page and $0.50 a colour page,
// whatever is on them. Nothing is measured and there is never an ink line.
import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, rgb } from "pdf-lib";

process.env.SENDLETTER_INK_PRICING = "0";

const { inkPricingOn, INK_PRICING_DEFAULT, quote, assumedColourCents, pagePricingFromInk, pagePricingDefault, COLOUR_SINGLE_CENTS, FROM_ALL_IN_CENTS } = await import("../src/lib/pricing.ts");
const { priceDocument, priceTypeset } = await import("../src/lib/page-ink.ts");

test("the shipped setting is flat prices until it is switched on", () => {
  assert.equal(INK_PRICING_DEFAULT, false);
  assert.equal(inkPricingOn(), false);
  delete process.env.SENDLETTER_INK_PRICING;
  assert.equal(inkPricingOn(), false, "with nothing set, the code's own setting applies");
  process.env.SENDLETTER_INK_PRICING = "0";
});

test("flat: colour is $0.50 a page, black and white $0.15, with no ink line, in quotes", () => {
  const colour = quote({ pages: 3, size: "standard", colour: true, duplex: true, channel: "web" });
  const bw = quote({ pages: 3, size: "standard", colour: false, duplex: true, channel: "web" });
  assert.equal(colour.lines.find((l) => l.key === "pages")!.totalCents, 150);
  assert.equal(bw.lines.find((l) => l.key === "pages")!.totalCents, 45);
  assert.equal(colour.lines.some((l) => l.key === "ink"), false);
  assert.equal(assumedColourCents(), 50);
  assert.equal(COLOUR_SINGLE_CENTS, 200 + 10 + 50 + 124);
  assert.equal(FROM_ALL_IN_CENTS, 200 + 10 + 15 + 124);
});

test("flat: measured coverage changes nothing", () => {
  const heavy = { c: 1, m: 1, y: 1, k: 1, dark: 1 };
  assert.deepEqual(pagePricingFromInk([heavy, null, heavy], true).perPageCents, [50, 50, 50]);
  assert.deepEqual(pagePricingFromInk([heavy, null], false).perPageCents, [15, 15]);
  assert.deepEqual(pagePricingDefault(2, true).perPageCents, [50, 50]);
  assert.deepEqual(priceTypeset(2, true).perPageCents, [50, 50]);
});

test("flat: documents are not even opened, so a hostile file costs nothing to price", async () => {
  const d = await PDFDocument.create();
  for (let i = 0; i < 200; i++) d.addPage([612, 792]).drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(1, 0, 0) });
  const bytes = new Uint8Array(await d.save());
  const t = Date.now();
  const p = await priceDocument(bytes, 200, true);
  assert.ok(Date.now() - t < 50, `took ${Date.now() - t} ms`);
  assert.equal(p.totalCents, 200 * 50);
  assert.equal((await priceDocument(bytes, 200, false)).totalCents, 200 * 15);
  assert.equal((await priceDocument(new Uint8Array(0), 2, true)).totalCents, 100);
});

test("flat: the switch can be turned on and the same code prices by ink", async () => {
  process.env.SENDLETTER_INK_PRICING = "1";
  try {
    assert.equal(inkPricingOn(), true);
    assert.equal(assumedColourCents(), 149);
    const d = await PDFDocument.create();
    d.addPage([612, 792]).drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(1, 0, 0) });
    assert.equal((await priceDocument(new Uint8Array(await d.save()), 1, true)).totalCents, 250);
  } finally {
    process.env.SENDLETTER_INK_PRICING = "0";
  }
});

test("flat: a quote with an explicit ink total is still checked and itemised (the API route never sends one while flat)", () => {
  const q = quote({ pages: 1, size: "standard", colour: true, duplex: true, channel: "web", pagesCents: 250 });
  assert.equal(q.lines.find((l) => l.key === "ink")!.totalCents, 200);
});
