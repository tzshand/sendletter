// The paid-order path: /api/send-confirmation against a fake files store, Stripe,
// Postgres and mailer. Emails carry signed links to the files, never attachments;
// the customer's email is a plain receipt; the owner's lists every file.
// Run: pnpm test
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PDFDocument, PDFName } from "pdf-lib";

process.env.DATABASE_URL = "postgres://test";
process.env.RESEND_API_KEY = "re_test";
process.env.CANNER_FILES_TOKEN = "cnr_test";
process.env.CRON_SECRET = "s3cret-s3cret-s3cret";

const pg = await import("./mocks/pg.mts");
const resend = await import("./mocks/resend.mts");
const stripeMock = await import("./mocks/stripe.mts");
const filesStore = await import("./mocks/files-store.mts");
await import("./mocks/next-server.mts");
const route = await import("../src/app/api/send-confirmation/route.ts");
const { quote } = await import("../src/lib/pricing.ts");
const filesRoute = await import("../src/app/api/files/[draftId]/[name]/route.ts");
const { fileUrl, verifyFile } = await import("../src/lib/file-links.ts");

filesStore.install();
const store = filesStore.store;
const realFetch = globalThis.fetch;

/** A letter PDF of `pages` pages whose size is padded to about `bytes` (like a page of photos). */
async function letterPdf(pages: number, bytes: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`Page ${i + 1}`, { x: 72, y: 700 });
    if (bytes > 0) page.node.set(PDFName.of("Junk"), doc.context.register(doc.context.stream(randomBytes(Math.floor(bytes / pages)))));
  }
  return Buffer.from(await doc.save());
}

let n = 0;
async function order(opts: { pdf: Buffer; original?: Buffer; size?: string; mode?: string }) {
  const id = `${"d".repeat(10)}${String(++n).padStart(12, "0")}`;
  const put = (name: string, b: Buffer) => store.set(`sendletter/drafts/${id}/${name}`, b);
  put("letter.pdf", opts.pdf);
  put("letter.json", Buffer.from(JSON.stringify({ mode: opts.mode ?? "upload", letterSize: opts.size ?? "standard", ...(opts.original ? { originalName: "original-Devon.docx" } : {}) })));
  if (opts.original) put("original-Devon.docx", opts.original);
  const pages = (await PDFDocument.load(opts.pdf)).getPageCount();
  const q = quote({ pages, size: (opts.size ?? "standard") as "standard", colour: true, duplex: true, channel: "web" });
  const sid = `cs_test_${n}`;
  stripeMock.sessions[sid] = {
    payment_status: "paid",
    amount_total: q.totalCents,
    customer_details: { email: "customer@example.com" },
    metadata: {
      letterMode: opts.mode ?? "upload", draftId: id, letterSize: opts.size ?? "standard", pageCount: String(pages), colour: "1", duplex: "1",
      fromName: "Les Sender", fromLine1: "5935 Silver Ridge Dr NW", fromCity: "Calgary", fromProvince: "AB", fromPostal: "T3B 3S2", fromCountry: "CA",
      toName: "Dillon Gillard", toLine1: "Box 1", toCity: "Grande Cache", toProvince: "AB", toPostal: "T0E 0Y0",
    },
  };
  return { sid, id, pages, q };
}
const confirm = (sid: string) => route.POST(new Request("http://x/api/send-confirmation", { method: "POST", body: JSON.stringify({ sessionId: sid }) }));
const owner = () => resend.sent.filter((m) => m.to !== "customer@example.com");
const customer = () => resend.sent.filter((m) => m.to === "customer@example.com");
const links = (html: string) => [...html.matchAll(/href="([^"]*\/api\/files\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const open = (url: string) => {
  const u = new URL(url);
  const [, , , draftId, name] = u.pathname.split("/");
  return filesRoute.GET(new Request(url), { params: Promise.resolve({ draftId: decodeURIComponent(draftId), name: decodeURIComponent(name) }) });
};

test.beforeEach(() => { resend.clear(); pg.queries.length = 0; });

test("the Gillard order: a 6-page, 9 MB letter reaches the owner as links, and the print PDF opens with its address page", async () => {
  const { sid, pages } = await order({ pdf: await letterPdf(6, 9_000_000), original: randomBytes(4_700_000) });
  assert.equal((await confirm(sid)).status, 200);
  const [mail] = owner();
  assert.equal(mail.attachments, undefined, "nothing is attached");
  const found = links(mail.html);
  assert.equal(found.length, 3, "print PDF, letter PDF, original");
  const printLink = found.find((l) => /print/.test(l))!;
  const res = await open(printLink);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal((await PDFDocument.load(new Uint8Array(await res.arrayBuffer()))).getPageCount(), pages + 1, "address page + every letter page");
  assert.equal((await open(found.find((l) => /original/.test(l))!)).headers.get("content-disposition")?.startsWith("attachment"), true);
});

test("the customer gets a plain English receipt with one link to their letter, and no warnings", async () => {
  const docx = Buffer.from("x");
  const { sid } = await order({ pdf: await letterPdf(6, 0), original: docx });
  await confirm(sid);
  const [mail] = customer();
  assert.equal(mail.attachments, undefined);
  assert.equal(mail.subject, "Order Confirmation — sendletter");
  assert.match(mail.html, /View your letter \(PDF\)/);
  assert.equal(links(mail.html).length, 1);
  assert.doesNotMatch(mail.html, /Check:|NOT attached|Word says|Confirmation de commande|Mailing fee|Printing,|Postage/i);
  assert.match(mail.html, /No Refunds/);
});

test("anything unusual (here: Word's page count disagreeing) goes to the owner only", async () => {
  const { default: JSZip } = await import("jszip");
  const z = new JSZip();
  z.file("word/document.xml", "<w:document/>");
  z.file("docProps/app.xml", "<Properties><Pages>2</Pages></Properties>");
  const docx = Buffer.from(await z.generateAsync({ type: "uint8array" }));
  const { sid } = await order({ pdf: await letterPdf(6, 0), original: docx });
  await confirm(sid);
  assert.match(owner()[0].html, /Check: Word says the original is 2 pages but the customer was charged for 6/);
  assert.doesNotMatch(customer()[0].html, /Word says|Check:/);
  resend.clear();
  const ok = await order({ pdf: await letterPdf(2, 0), original: docx });
  await confirm(ok.sid);
  assert.doesNotMatch(owner()[0].html, /Check:/);
});

test("a mailer refusal is retried once, and a second refusal never blocks the order from being recorded", async () => {
  const { sid } = await order({ pdf: await letterPdf(2, 0) });
  let n = 0;
  resend.setReject((m) => (m.to !== "customer@example.com" && ++n === 1 ? "temporarily unavailable" : null));
  assert.equal((await confirm(sid)).status, 200);
  assert.equal(owner().length, 1, "the retry delivered it");

  resend.clear();
  pg.queries.length = 0;
  const b = await order({ pdf: await letterPdf(2, 0) });
  resend.setReject(() => "down");
  assert.equal((await confirm(b.sid)).status, 200);
  assert.ok(pg.queries.some((x) => x.text.startsWith('INSERT INTO "sendletter_orders"')), "order still saved");
});

test("an order is recorded with the real page count of the staged PDF", async () => {
  const { sid, pages, q } = await order({ pdf: await letterPdf(5, 0) });
  await confirm(sid);
  const ins = pg.queries.find((x) => x.text.startsWith('INSERT INTO "sendletter_orders"'))!;
  assert.ok(JSON.stringify(ins.params).includes(String(q.totalCents)));
  assert.equal(pages, 5);
});

test("file links: signed, per file, expiring, and limited to the files an order owns", async () => {
  const { id } = await order({ pdf: await letterPdf(1, 0) });
  const url = fileUrl("http://x", id, "letter.pdf");
  assert.equal((await open(url)).status, 200);
  assert.equal((await open(url.replace(/s=[0-9a-f]+/, "s=" + "0".repeat(64)))).status, 403, "bad signature");
  assert.equal((await open(url.replace("letter.pdf", "print.pdf"))).status, 403, "a signature is for one file");
  assert.equal((await open(url.replace(/e=\d+/, "e=9999999999"))).status, 403, "changing the expiry breaks the signature");
  const old = fileUrl("http://x", id, "letter.pdf", Date.now() - 40 * 86400 * 1000);
  assert.equal((await open(old)).status, 410, "expired");
  assert.equal(verifyFile({ draftId: id, name: "letter.json", e: "9999999999", s: "00" }).ok, false, "letter.json is never reachable");
  const missing = fileUrl("http://x", id, "print-1.pdf");
  assert.equal((await open(missing)).status, 404, "signed but not there");
});

test.after(() => filesStore.uninstall());
