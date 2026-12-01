// What a .docx says about itself that mammoth (the .docx -> HTML converter)
// throws away: how big each picture is meant to be, the document's own font,
// size and spacing, its side margins, and how many pages Word counted.
// Without them every photo is laid out at full pixel size and the text in the
// app's default typeface, so a two-page Word letter became six.
import JSZip from "jszip";

/** What a paragraph sets for itself, in points. Absent fields inherit. */
export type ParaFmt = { align?: "center" | "right" | "justify"; left?: number; first?: number; before?: number; after?: number };

export type DocxMeta = {
  /** Picture sizes in points (1/72 in), in document order. */
  images: { w: number; h: number }[];
  /** Page count Word saved in the file, if it did. */
  pages?: number;
  /** Body text size in points, line height as a multiple, space after a paragraph in points. */
  fontPt?: number;
  lineMult?: number;
  afterPt?: number;
  /** CSS font-family for the body text. */
  fontFamily?: string;
  /** Direct formatting of each paragraph (alignment, indents, spacing), in document order. */
  paras: ParaFmt[];
  /** Left and right page margins in points. */
  marginL?: number;
  marginR?: number;
};

const EMU_PER_PT = 12700;
const SERIF = /times|cambria|georgia|garamond|palatino|book antiqua|century|bookman|constantia|minion|baskerville/i;

function fontStack(name: string): string {
  const generic = SERIF.test(name) ? "serif" : "sans-serif";
  const alt = name === "Calibri" ? ", Carlito" : name === "Aptos" ? ", Calibri, Carlito" : "";
  // Single quotes: the stack goes inside a style="..." attribute.
  return `'${name.replace(/['"<>&]/g, "")}'${alt}, ${generic}`;
}

export async function readDocxMeta(data: ArrayBuffer | Uint8Array): Promise<DocxMeta> {
  const zip = await JSZip.loadAsync(data);
  const read = (name: string) => zip.file(name)?.async("string");
  const meta: DocxMeta = { images: [], paras: [] };

  const doc = await read("word/document.xml");
  if (doc) {
    for (const m of doc.matchAll(/<w:drawing\b[\s\S]*?<\/w:drawing>/g)) {
      const d = m[0];
      if (!/<a:blip\b[^>]*r:embed=/.test(d)) continue; // not a picture mammoth will emit
      const ext = d.match(/<wp:extent\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/);
      if (!ext) continue;
      meta.images.push({ w: Math.round(Number(ext[1]) / EMU_PER_PT), h: Math.round(Number(ext[2]) / EMU_PER_PT) });
    }
    for (const m of doc.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
      const ppr = m[1].match(/<w:pPr>([\s\S]*?)<\/w:pPr>/)?.[1] ?? "";
      const f: ParaFmt = {};
      const jc = ppr.match(/<w:jc w:val="(\w+)"/)?.[1];
      if (jc === "center") f.align = "center";
      else if (jc === "right" || jc === "end") f.align = "right";
      else if (jc === "both" || jc === "distribute") f.align = "justify";
      const ind = ppr.match(/<w:ind\b[^>]*>/)?.[0];
      if (ind) {
        const num = (re: RegExp) => { const v = ind.match(re)?.[1]; return v === undefined ? undefined : Number(v) / 20; };
        f.left = num(/w:(?:left|start)="(-?\d+)"/);
        const first = num(/w:firstLine="(-?\d+)"/), hang = num(/w:hanging="(-?\d+)"/);
        f.first = first ?? (hang !== undefined ? -hang : undefined);
      }
      const sp = ppr.match(/<w:spacing\b[^>]*>/)?.[0];
      if (sp) {
        const before = sp.match(/w:before="(\d+)"/), after = sp.match(/w:after="(\d+)"/);
        if (before) f.before = Number(before[1]) / 20;
        if (after) f.after = Number(after[1]) / 20;
      }
      meta.paras.push(f);
    }
    // The last section's margins (the one that applies to the body of a simple letter).
    const mar = [...doc.matchAll(/<w:pgMar\b[^>]*>/g)].pop()?.[0];
    const l = mar?.match(/w:left="(\d+)"/), r = mar?.match(/w:right="(\d+)"/);
    if (l && r) {
      meta.marginL = Number(l[1]) / 20;
      meta.marginR = Number(r[1]) / 20;
    }
  }

  const app = await read("docProps/app.xml");
  const pg = app?.match(/<Pages>(\d+)<\/Pages>/);
  if (pg) meta.pages = Number(pg[1]);

  const styles = await read("word/styles.xml");
  if (styles) {
    const defaults = styles.match(/<w:docDefaults>[\s\S]*?<\/w:docDefaults>/)?.[0] ?? "";
    const normal =
      [...styles.matchAll(/<w:style\b[^>]*>[\s\S]*?<\/w:style>/g)]
        .map((m) => m[0])
        .find((x) => /^<w:style\b[^>]*w:default="1"/.test(x) && /^<w:style\b[^>]*w:type="paragraph"/.test(x)) ?? "";
    const pick = (re: RegExp) => normal.match(re) ?? defaults.match(re);
    const sz = pick(/<w:sz w:val="(\d+)"/);
    if (sz) meta.fontPt = Number(sz[1]) / 2;
    const sp = pick(/<w:spacing\b[^>]*>/)?.[0];
    if (sp) {
      const after = sp.match(/w:after="(\d+)"/);
      const line = sp.match(/w:line="(\d+)"/);
      const rule = sp.match(/w:lineRule="(\w+)"/)?.[1];
      if (after) meta.afterPt = Number(after[1]) / 20;
      if (line && (!rule || rule === "auto")) meta.lineMult = Number(line[1]) / 240;
    }
    const fonts = pick(/<w:rFonts\b[^>]*>/)?.[0];
    let name = fonts?.match(/w:ascii="([^"]+)"/)?.[1];
    if (!name && fonts && /w:asciiTheme="minor/.test(fonts)) {
      const theme = await read("word/theme/theme1.xml");
      name = theme?.match(/<a:minorFont>\s*<a:latin typeface="([^"]+)"/)?.[1];
    }
    if (name) meta.fontFamily = fontStack(name);
  }
  return meta;
}

/** Page content width: 8.5in less 1in margins each side, in points. */
const CONTENT_W = 468;

/**
 * Gives each <img> the size the document asked for (both dimensions, so the
 * layout never depends on the picture having loaded). Only when the counts
 * match, so a document with shapes or text boxes we can't see never gets sizes
 * put on the wrong pictures.
 */
export function applyImageSizes(html: string, images: DocxMeta["images"], contentW = CONTENT_W): string {
  const count = (html.match(/<img\b/g) || []).length;
  if (!count || count !== images.length) return html;
  let i = 0;
  return html.replace(/<img\b/g, () => {
    const { w, h } = images[i++];
    const k = w > contentW ? contentW / w : 1;
    return `<img style="width:${Math.round(w * k)}px;height:${Math.round(h * k)}px"`;
  });
}

/**
 * Wraps converted Word HTML so it is typeset the way the document says: its own
 * text size, line spacing, paragraph gap, typeface and side margins, instead of
 * the app's 12 pt Times. The page is a 612 px frame (1 px = 1 pt).
 */
export function styleLikeDocument(html: string, meta: DocxMeta): string {
  const css: string[] = [];
  if (meta.fontPt) css.push(`font-size:${meta.fontPt}px`);
  if (meta.fontFamily) css.push(`font-family:${meta.fontFamily}`);
  if (meta.lineMult) css.push(`line-height:${meta.lineMult}`);
  if (meta.afterPt !== undefined) css.push(`--p-gap:${meta.afterPt}px`);
  if (meta.marginL !== undefined && meta.marginR !== undefined) {
    css.push(`margin-left:${72 - meta.marginL}px`, `margin-right:${72 - meta.marginR}px`);
  }
  if (!css.length) return html;
  return `<div data-docx-style style="${css.join(";")}">${html}</div>`;
}

/**
 * Applies each paragraph's own alignment, indents and spacing to the matching
 * block of converted HTML. The blocks come out of the converter in the same order
 * as the paragraphs; if the counts differ (text boxes, shapes) nothing is applied
 * rather than put a right-aligned date on the wrong paragraph.
 */
export function applyParagraphFormats(html: string, paras: ParaFmt[]): string {
  const blocks = html.match(/<(?:p|h[1-6]|li)\b[^>]*>/g) || [];
  if (!paras.length || blocks.length !== paras.length) return html;
  let i = 0;
  return html.replace(/<(p|h[1-6]|li)\b([^>]*)>/g, (_m, tag: string, attrs: string) => {
    const f = paras[i++];
    const css: string[] = [];
    if (f.align) css.push(`text-align:${f.align}`);
    if (tag !== "li") {
      if (f.left) css.push(`margin-left:${f.left}px`);
      if (f.first) css.push(`text-indent:${f.first}px`);
    }
    if (f.before) css.push(`margin-top:${f.before}px`);
    if (f.after !== undefined) css.push(`margin-bottom:${f.after}px`);
    return css.length ? `<${tag}${attrs} style="${css.join(";")}">` : `<${tag}${attrs}>`;
  });
}
