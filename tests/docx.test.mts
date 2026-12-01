// What we read out of a .docx that the converter drops: picture sizes, the
// document's own type, and Word's page count. Run: pnpm test
import test from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";

const { readDocxMeta, applyImageSizes, applyParagraphFormats, styleLikeDocument } = await import("../src/lib/docx-meta.ts");

const pic = (cx: number, cy: number) =>
  `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
const shape = `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="100" cy="100"/><a:graphic><a:graphicData><wps:wsp/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

async function docx(opts: { body?: string; styles?: string; pages?: number; theme?: string } = {}) {
  const z = new JSZip();
  z.file("word/document.xml", `<w:document><w:body>${opts.body ?? ""}<w:sectPr><w:pgMar w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>`);
  if (opts.styles) z.file("word/styles.xml", opts.styles);
  if (opts.pages) z.file("docProps/app.xml", `<Properties><Pages>${opts.pages}</Pages></Properties>`);
  if (opts.theme) z.file("word/theme/theme1.xml", opts.theme);
  return z.generateAsync({ type: "uint8array" });
}

test("picture sizes come from the document, in points, in order; shapes are not pictures", async () => {
  const meta = await readDocxMeta(await docx({ body: pic(2540000, 1270000) + shape + pic(5080000, 2540000) }));
  assert.deepEqual(meta.images, [{ w: 200, h: 100 }, { w: 400, h: 200 }]);
});

test("Word's saved page count is read", async () => {
  assert.equal((await readDocxMeta(await docx({ pages: 2 }))).pages, 2);
  assert.equal((await readDocxMeta(await docx())).pages, undefined);
});

test("type, line spacing, paragraph gap and the theme font come from the styles", async () => {
  const styles = `<w:styles><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="minorHAnsi"/><w:sz w:val="22"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`;
  const theme = `<a:theme><a:minorFont><a:latin typeface="Aptos"/></a:minorFont></a:theme>`;
  const m = await readDocxMeta(await docx({ styles, theme }));
  assert.equal(m.fontPt, 11);
  assert.equal(m.afterPt, 8);
  assert.ok(Math.abs(m.lineMult! - 259 / 240) < 1e-9);
  assert.match(m.fontFamily!, /Aptos/);
  assert.equal(m.marginL, 72);
});

test("a Normal style that sets its own size wins over the defaults", async () => {
  const styles = `<w:styles><w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
    <w:style w:styleId="Normal" w:type="paragraph" w:default="1"><w:rPr><w:rFonts w:ascii="Times New Roman"/><w:sz w:val="24"/></w:rPr></w:style></w:styles>`;
  const m = await readDocxMeta(await docx({ styles }));
  assert.equal(m.fontPt, 12);
  assert.match(m.fontFamily!, /Times New Roman.*serif/);
});

test("sizes are applied only when every picture is accounted for", () => {
  const html = `<p><img src="a"/></p><p><img src="b"/></p>`;
  const sized = applyImageSizes(html, [{ w: 100, h: 50 }, { w: 936, h: 468 }]);
  assert.match(sized, /width:100px;height:50px/);
  assert.match(sized, /width:468px;height:234px/, "wider than the page: scaled to fit, keeping its shape");
  assert.equal(applyImageSizes(html, [{ w: 100, h: 50 }]), html, "count mismatch: leave alone");
});

test("the style wrapper keeps every declaration (no quote can cut the attribute short)", async () => {
  const meta = { images: [], fontPt: 11, lineMult: 1.08, afterPt: 8, marginL: 54, marginR: 54, fontFamily: "'Aptos', Calibri, Carlito, sans-serif" };
  const out = styleLikeDocument("<p>x</p>", meta);
  const style = out.match(/style="([^"]*)"/)![1];
  for (const d of ["font-size:11px", "line-height:1.08", "--p-gap:8px", "margin-left:18px", "margin-right:18px", "font-family:'Aptos'"]) {
    assert.ok(style.includes(d), `${d} in ${style}`);
  }
  assert.equal(styleLikeDocument("<p>x</p>", { images: [] }), "<p>x</p>", "nothing known: untouched");
});

test("paragraph alignment, indents and spacing are read and put on the matching blocks", async () => {
  const body =
    `<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>date</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/><w:spacing w:before="240" w:after="0"/></w:pPr><w:r><w:t>title</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:ind w:left="720" w:firstLine="360"/></w:pPr><w:r><w:t>body</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>plain</w:t></w:r></w:p>`;
  const meta = await readDocxMeta(await docx({ body }));
  assert.equal(meta.paras.length, 4);
  assert.deepEqual(meta.paras[0], { align: "right" });
  assert.deepEqual(meta.paras[1], { align: "center", before: 12, after: 0 });
  assert.deepEqual(meta.paras[2], { left: 36, first: 18 });
  const html = applyParagraphFormats("<p>date</p><h1>title</h1><p>body</p><p>plain</p>", meta.paras);
  assert.match(html, /<p style="text-align:right">date/);
  assert.match(html, /<h1 style="text-align:center;margin-top:12px;margin-bottom:0px">title/);
  assert.match(html, /<p style="margin-left:36px;text-indent:18px">body/);
  assert.match(html, /<p>plain/);
  // A block count that doesn't match the paragraphs (a text box, say): apply nothing.
  assert.equal(applyParagraphFormats("<p>date</p>", meta.paras), "<p>date</p>");
});
