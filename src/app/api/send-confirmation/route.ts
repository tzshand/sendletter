import { NextResponse } from "next/server";
import { Resend } from "resend";
import { getDb, DbConnectionError, type OrderInsert } from "@/lib/db";
import { getStripe } from "@/lib/stripe";
import { SIZE_LABELS_BILINGUAL } from "@/lib/pricing";
import { escapeHtml, stripControl } from "@/lib/sanitize";
import { DraftStoreError, isCompleteDraft, isDraftId, loadDraft, putDraftFile } from "@/lib/draft-store";
import { quote, type LetterSize, type Quote } from "@/lib/pricing";
import { buildPrintFiles, countPdfPages, type PrintFile } from "@/lib/print-pdf";
import { fromLinesFromMetadata, toLinesFromMetadata } from "@/lib/address";
import { fulfilmentHtml } from "@/lib/fulfilment";
import { readDocxMeta } from "@/lib/docx-meta";
import { sendChecked } from "@/lib/mail";
import { fileUrl } from "@/lib/file-links";

function getResend() {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("RESEND_API_KEY is not set");
  return new Resend(key);
}

const INTERNAL_EMAIL = "colinh.shand@gmail.com";

const SIZE_LABELS = SIZE_LABELS_BILINGUAL;

function formatAddress(name: string, line1: string, line2: string, city: string, province: string, postal: string, country?: string): string {
  const e = (s: string) => escapeHtml(stripControl(s));
  const lines = [e(name), e(line1)];
  if (line2) lines.push(e(line2));
  const cityParts = [city, province].filter(Boolean).map(e).join(", ");
  lines.push([cityParts, postal ? e(postal) : ""].filter(Boolean).join("  "));
  if (country && country !== "CA") {
    const NAMES: Record<string, string> = { US: "United States", GB: "United Kingdom", FR: "France", DE: "Germany", AU: "Australia" };
    lines.push(e(NAMES[country] || country));
  }
  return lines.join("<br/>");
}

function buildEmailHtml(meta: Record<string, string>, amount: string, date: string, letterUrl?: string): string {
  const size = SIZE_LABELS[meta.letterSize] || SIZE_LABELS.standard;
  const pages = escapeHtml(meta.pageCount || "1");
  const fromAddr = formatAddress(meta.fromName, meta.fromLine1, meta.fromLine2 || "", meta.fromCity, meta.fromProvince, meta.fromPostal, meta.fromCountry);
  const toAddr = formatAddress(meta.toName, meta.toLine1, meta.toLine2 || "", meta.toCity, meta.toProvince, meta.toPostal, meta.toCountry);

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"/></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111;max-width:560px;margin:0 auto;padding:24px;">

<div style="text-align:center;margin-bottom:24px;">
  <img src="https://sendletter.app/goose-128-letter.png" alt="sendletter" width="48" height="48" style="display:block;margin:0 auto 8px;"/>
  <div style="font-weight:700;font-size:16px;color:#111;">sendletter</div>
</div>

<h2 style="font-size:18px;margin:0 0 8px;">Order Confirmation</h2>
<p style="font-size:13px;color:#666;margin:0 0 16px;">Thank you for your order. Your letter has been queued for printing and will be mailed within 1 business day via Canada Post.</p>

<table style="width:100%;font-size:13px;border-collapse:collapse;margin-bottom:16px;">
  <tr><td style="padding:6px 0;color:#888;">Date</td><td style="padding:6px 0;text-align:right;">${date}</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Amount</td><td style="padding:6px 0;text-align:right;font-weight:600;">${amount} CAD</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Format</td><td style="padding:6px 0;text-align:right;">${size.en}</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Pages</td><td style="padding:6px 0;text-align:right;">${pages}</td></tr>
</table>

<table style="width:100%;font-size:13px;border-collapse:collapse;margin-bottom:16px;">
  <tr>
    <td style="padding:8px 12px;vertical-align:top;width:50%;background:#fafafa;border-radius:6px 0 0 6px;">
      <div style="color:#888;font-size:11px;margin-bottom:4px;">From</div>
      ${fromAddr}
    </td>
    <td style="padding:8px 12px;vertical-align:top;width:50%;background:#fafafa;border-radius:0 6px 6px 0;border-left:1px solid #eee;">
      <div style="color:#888;font-size:11px;margin-bottom:4px;">To</div>
      ${toAddr}
    </td>
  </tr>
</table>

${letterUrl ? `<p style="font-size:13px;margin:0 0 16px;"><a href="${escapeHtml(letterUrl)}" style="color:#F0513C;">View your letter (PDF)</a></p>` : ""}

<div style="background:#f5f5f5;border-radius:8px;padding:12px 16px;font-size:11px;color:#888;margin:16px 0;">
  <strong>No Refunds:</strong> All sales are final. The service is considered rendered at the time of payment. Canada Post's delivery standard is 2 to 4 business days after posting (an estimate, not a guarantee).<br/>
  <strong>Merchant:</strong> sendletter &middot; <a href="https://sendletter.app" style="color:#888;">sendletter.app</a> &middot; <a href="mailto:support@sendletter.app" style="color:#888;">support@sendletter.app</a><br/>
  <strong>Terms:</strong> <a href="https://sendletter.app/terms" style="color:#888;">sendletter.app/terms</a>
</div>

</body></html>`;
}

const filesHtml = (files: { label: string; url: string }[]) =>
  `<div style="margin:16px 0;font-size:13px;"><strong>Files</strong>${
    files.length
      ? files.map((f) => `<div style="margin-top:4px;"><a href="${escapeHtml(f.url)}" style="color:#F0513C;">${escapeHtml(f.label)}</a></div>`).join("")
      : '<div style="margin-top:4px;color:#b3261e;">No files were saved for this order.</div>'
  }</div>`;

function buildInternalEmailHtml(
  meta: Record<string, string>,
  amount: string,
  date: string,
  customerEmail: string,
  sessionId: string,
  letterMode: string,
  files: { label: string; url: string }[],
  notes: string[],
  draftId: string | undefined,
  fulfilment?: string,
): string {
  const eh = escapeHtml;
  const size = SIZE_LABELS[meta.letterSize] || SIZE_LABELS.standard;
  const pages = eh(meta.pageCount || "1");

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"/></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111;max-width:600px;margin:0 auto;padding:24px;">

<h2 style="font-size:18px;margin:0 0 16px;color:#F0513C;">New sendletter Order</h2>

<table style="width:100%;font-size:13px;border-collapse:collapse;margin-bottom:16px;">
  <tr><td style="padding:6px 0;color:#888;width:140px;">Date</td><td style="padding:6px 0;">${eh(date)}</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Stripe Session</td><td style="padding:6px 0;font-family:monospace;font-size:11px;">${eh(sessionId)}</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Customer Email</td><td style="padding:6px 0;">${eh(customerEmail)}</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Amount</td><td style="padding:6px 0;font-weight:600;">${eh(amount)} CAD</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Mode</td><td style="padding:6px 0;">${eh(letterMode)}</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Format</td><td style="padding:6px 0;">${size.en}</td></tr>
  <tr><td style="padding:6px 0;color:#888;">Pages</td><td style="padding:6px 0;">${pages}</td></tr>
</table>

<h3 style="font-size:14px;margin:16px 0 8px;">From (Return Address)</h3>
<p style="font-size:13px;margin:0;line-height:1.6;">
  ${eh(meta.fromName || "")}<br/>
  ${eh(meta.fromLine1 || "")}<br/>
  ${meta.fromLine2 ? eh(meta.fromLine2) + "<br/>" : ""}${eh(meta.fromCity || "")}, ${eh(meta.fromProvince || "")} ${eh(meta.fromPostal || "")}${meta.fromCountry && meta.fromCountry !== "CA" ? "<br/>" + eh(meta.fromCountry) : ""}
</p>

<h3 style="font-size:14px;margin:16px 0 8px;">To (Mailing Address)</h3>
<p style="font-size:13px;margin:0;line-height:1.6;">
  ${eh(meta.toName || "")}<br/>
  ${eh(meta.toLine1 || "")}<br/>
  ${meta.toLine2 ? eh(meta.toLine2) + "<br/>" : ""}${eh(meta.toCity || "")}, ${eh(meta.toProvince || "")} ${eh(meta.toPostal || "")}${meta.toCountry && meta.toCountry !== "CA" ? "<br/>" + eh(meta.toCountry) : ""}
</p>

${fulfilment ?? filesHtml(files)}
<div style="background:#f0f9f0;border-radius:8px;padding:12px 16px;font-size:12px;color:#666;margin:20px 0;">
  ${notes.map((n) => `<strong style="color:#b45309;">Check: ${eh(n)}</strong><br/>`).join("")}<strong>Saved copy:</strong> ${draftId ? `files store: drafts/${eh(draftId)}/ (canner files ls drafts/${eh(draftId)})` : "none saved"}
</div>

</body></html>`;
}

export async function POST(req: Request) {
  try {
    // Only sessionId is needed: the document is read back from the server. The
    // rest is what pre-staging clients posted, kept for sessions already in flight.
    const body = await req.json();
    const sessionId: string | undefined = body.sessionId;
    let pdfBase64: string | undefined = body.pdfBase64;
    let htmlContent: string | undefined = body.htmlContent;
    let letterData: Record<string, unknown> | undefined = body.letterData;
    let letterMode: string | undefined = body.letterMode;
    let originalFile: { base64: string; name: string; type?: string } | undefined = body.originalFile;

    if (!sessionId) {
      return NextResponse.json({ error: "Missing session ID" }, { status: 400 });
    }

    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.payment_status !== "paid") {
      return NextResponse.json({ error: "Payment not completed" }, { status: 400 });
    }

    const email = session.customer_details?.email;
    if (!email) {
      return NextResponse.json({ error: "No customer email" }, { status: 400 });
    }

    // Idempotency: the success page can call this endpoint more than once for
    // the same paid session (e.g. a reload), which previously sent duplicate
    // confirmation emails — and the retry often lacked the attachment because
    // the client had already cleared the uploaded file. If we've already
    // recorded an order for this session, do nothing further.
    //
    // If that probe cannot run, we must NOT proceed: an unreachable database
    // means every reload looks like a first visit, which is precisely the
    // duplicate-email bug this check exists to prevent. Fail closed and let the
    // client retry — the payment is already captured and the order is
    // recoverable from Stripe, so a delayed receipt beats a repeated one.
    let existingOrder: { id: string } | null = null;
    try {
      const existingDb = getDb();
      const res = await existingDb
        .from("sendletter_orders")
        .select("id")
        .eq("stripe_session_id", sessionId)
        .maybeSingle();
      existingOrder = res.data;
    } catch (e) {
      if (e instanceof DbConnectionError) {
        console.error("send-confirmation: database unreachable, refusing to send:", e.message);
        return NextResponse.json(
          { error: "Temporarily unavailable. Please retry." },
          { status: 503, headers: { "Retry-After": "15" } },
        );
      }
      throw e;
    }
    if (existingOrder) {
      return NextResponse.json({ ok: true, alreadyProcessed: true });
    }

    const meta = (session.metadata || {}) as Record<string, string>;
    const amount = ((session.amount_total || 0) / 100).toFixed(2);
    const date = new Date().toLocaleDateString("en-CA");

    // The document comes from the server-side staged copy (uploaded and
    // verified before checkout, see lib/draft-store.ts), not from the browser.
    // Sessions created before staging existed have no draftId and still use
    // whatever the browser posted.
    const draftId = isDraftId(meta.draftId) ? meta.draftId : undefined;
    let stagedPdf: Buffer | null = null;
    if (draftId) {
      try {
        const staged = await loadDraft(draftId);
        stagedPdf = staged.pdf;
        if (isCompleteDraft(staged)) {
          pdfBase64 = staged.pdf?.toString("base64");
          originalFile = staged.original
            ? { base64: staged.original.data.toString("base64"), name: staged.original.name.replace(/^original-/, "") }
            : undefined;
          htmlContent = staged.meta?.htmlContent;
          letterData = staged.meta?.letterData;
          letterMode = staged.meta?.mode;
        }
      } catch (e) {
        // Can't tell "no document" from "store unreachable": don't decide, let
        // the client retry (payment is already captured; a delay is harmless).
        console.error("send-confirmation: draft store unreachable, refusing to proceed:", e instanceof DraftStoreError ? e.message : e);
        return NextResponse.json(
          { error: "Temporarily unavailable. Please retry." },
          { status: 503, headers: { "Retry-After": "15" } },
        );
      }
    }

    const hasPdf = !!(pdfBase64 && typeof pdfBase64 === "string");
    const hasHtml = !!(htmlContent && typeof htmlContent === "string");
    const mode = letterMode || meta.letterMode || "unknown";

    // Price the order again from the staged PDF's real page count (the same
    // quote checkout charged, see lib/pricing.ts) and build the print-ready PDFs.
    // Best effort: the customer has paid, so a failure here is logged and the
    // order still goes through with the plain letter attached.
    let q: Quote | undefined;
    const printFiles: PrintFile[] = [];
    if (draftId && stagedPdf) {
      try {
        const pages = await countPdfPages(stagedPdf);
        q = quote({
          pages,
          size: (meta.letterSize as LetterSize) || "standard",
          colour: meta.colour !== "0",
          duplex: meta.duplex !== "0",
          channel: "web",
          ...(/^\d+$/.test(meta.pagesCents ?? "") ? { pagesCents: Number(meta.pagesCents) } : {}),
        });
        if (q.totalCents !== (session.amount_total ?? 0)) {
          console.error(`send-confirmation: charged ${session.amount_total} but quote is ${q.totalCents} for ${sessionId} (rates ${meta.pricingVersion} -> ${q.version})`);
        }
        printFiles.push(
          ...(await buildPrintFiles({
            letterPdf: stagedPdf,
            size: q.size,
            mailings: q.mailings,
            from: fromLinesFromMetadata(meta),
            to: toLinesFromMetadata(meta),
          })),
        );
        for (const f of printFiles) await putDraftFile(draftId, f.name, Buffer.from(f.bytes), "application/pdf");
      } catch (e) {
        console.error(`send-confirmation: could not build print files for ${sessionId}:`, e instanceof Error ? e.message : e);
      }
    }

    const saveOrder = async () => {
      try {
        const db = getDb();
        const order: OrderInsert = {
          stripe_session_id: sessionId,
          stripe_payment_status: session.payment_status,
          customer_email: email,
          letter_mode: mode,
          letter_size: meta.letterSize || "standard",
          page_count: q ? q.pages : parseInt(meta.pageCount || "1", 10),
          amount_cents: session.amount_total || 0,
          from_name: meta.fromName || "",
          from_line1: meta.fromLine1 || "",
          from_city: meta.fromCity || "",
          from_province: meta.fromProvince || "",
          from_postal: meta.fromPostal || "",
          from_country: meta.fromCountry || "CA",
          to_name: meta.toName || "",
          to_line1: meta.toLine1 || "",
          to_city: meta.toCity || "",
          to_province: meta.toProvince || "",
          to_postal: meta.toPostal || "",
          to_country: meta.toCountry || "CA",
          has_pdf_attachment: hasPdf,
          letter_html: hasHtml ? htmlContent : letterData ? buildSimpleLetterHtml(letterData, meta.letterSize || "standard") : undefined,
          ...(q
            ? {
                colour: q.colour,
                duplex: q.duplex,
                mailings: q.mailings.length,
                sheets: q.mailings.reduce((n, m) => n + m.sheets, 0),
                stamps: q.stamps,
                est_weight_g: q.mailings.reduce((n, m) => n + m.weightGrams, 0),
                price_breakdown: q,
                pricing_version: q.version,
                from_lines: meta.fromLines || null,
                print_files: printFiles.length ? `drafts/${draftId}/` : null,
              }
            : {}),
        };
        const { error: dbError } = await db.from("sendletter_orders").insert(order);
        if (dbError) console.error("DB insert failed (non-blocking):", dbError);
      } catch (e) {
        console.error("DB connection failed (non-blocking):", e);
      }
    };

    const resend = getResend();
    const FROM = "sendletter <noreply@sendletter.app>";
    const ORIGIN = process.env.NEXT_PUBLIC_SITE_URL || "https://sendletter.app";

    // Files are linked, not attached (they live in the files store; see lib/file-links.ts).
    const files: { label: string; url: string }[] = [];
    let letterUrl: string | undefined;
    try {
    if (draftId) {
      for (const f of printFiles) files.push({ label: `Print-ready PDF: ${f.name}`, url: fileUrl(ORIGIN, draftId, f.name) });
      if (stagedPdf) {
        letterUrl = fileUrl(ORIGIN, draftId, "letter.pdf");
        files.push({ label: "Letter PDF (as submitted, no address page)", url: letterUrl });
      }
      if (originalFile?.name) files.push({ label: `Customer's original: ${originalFile.name}`, url: fileUrl(ORIGIN, draftId, `original-${originalFile.name}`) });
    }
    } catch (e) {
      // No signing secret: send the emails without links rather than not at all.
      console.error("send-confirmation: could not make file links:", e instanceof Error ? e.message : e);
      files.length = 0;
      letterUrl = undefined;
    }

    // A Word file records its own page count. If the letter we printed is much longer, our
    // layout disagrees with Word's: say so, so it is looked at before it is mailed.
    const notes: string[] = [];
    if (originalFile?.base64 && q) {
      try {
        const word = (await readDocxMeta(Buffer.from(originalFile.base64, "base64"))).pages;
        if (word && q.pages > word + Math.max(1, Math.ceil(word * 0.25))) {
          notes.push(`Word says the original is ${word} page${word > 1 ? "s" : ""} but the customer was charged for ${q.pages}. Compare the original with the print PDF.`);
        }
      } catch { /* not a readable .docx: nothing to compare */ }
    }
    if (!files.length) notes.push("No document was found for this order.");

    // Mail is checked: the mailer replies with {error} rather than throwing.
    const deliver = async (msg: { to: string; subject: string; html: string }) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await sendChecked(resend, { from: FROM, ...msg });
        } catch (e) {
          console.error(`send-confirmation: email to ${msg.to === INTERNAL_EMAIL ? "owner" : "customer"} failed (attempt ${attempt}) for ${sessionId}:`, e instanceof Error ? e.message : e);
          if (attempt >= 2) throw e;
        }
      }
    };

    try {
      await deliver({ to: email, subject: "Order Confirmation — sendletter", html: buildEmailHtml(meta, amount, date, letterUrl) });
    } catch { /* logged; the order is still recorded and sent to the owner */ }

    try {
      await deliver({
        to: INTERNAL_EMAIL,
        subject: `New Order: ${stripControl(meta.toName || "")} in ${stripControl(meta.toCity || "")}, ${stripControl(meta.toProvince || "")} — $${amount}`,
        html: buildInternalEmailHtml(
          meta, amount, date, email, sessionId, mode, files, notes, draftId,
          q
            ? fulfilmentHtml({
                q,
                from: fromLinesFromMetadata(meta),
                to: toLinesFromMetadata(meta),
                stagedPath: draftId ? `drafts/${draftId}/` : undefined,
                printFiles: printFiles.map((f) => f.name),
                files,
              })
            : undefined,
        ),
      });
    } catch (e) {
      console.error("Internal email failed (non-blocking):", e);
    }

    // Save order to database
    await saveOrder();

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Email send error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

const PAGE_H: Record<string, number> = { standard: 792, large: 792, legal: 1008 };

function printPageCss(letterSize: string): string {
  const h = PAGE_H[letterSize] || 792;
  return `
    @page { size: 8.5in ${h === 1008 ? "14in" : "11in"}; margin: 0; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    /* min-height, not height, and no clipping: a letter longer than one page
       must flow onto the next. This file is the recovery copy of the text. */
    html, body { width: 612px; min-height: ${h}px; }
    body {
      font-family: "Times New Roman", serif;
      font-size: 12pt;
      line-height: 1.5;
      color: #000;
      background: #fff;
      padding: 72px;
    }
  `;
}

function buildPrintHtml(content: string, letterSize: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>${printPageCss(letterSize)}</style></head><body>${content}</body></html>`;
}

function buildSimpleLetterHtml(data: Record<string, unknown>, letterSize: string): string {
  const d = data as Record<string, string>;
  const e = (s: string) => escapeHtml(stripControl(s));
  const parts: string[] = [];

  if (d.date) parts.push(`<div style="text-align:right;margin-bottom:20pt;">${e(d.date)}</div>`);
  if (d.reference) parts.push(`<div style="margin-bottom:12pt;font-size:0.9em;">Ref: ${e(d.reference)}</div>`);
  if (d.subject) parts.push(`<div style="margin-bottom:16pt;"><strong>Re: ${e(d.subject)}</strong></div>`);
  if (d.greeting) parts.push(`<div style="margin-bottom:12pt;">${e(d.greeting)}</div>`);
  if (d.body) parts.push(`<div style="white-space:pre-wrap;">${e(d.body)}</div>`);
  if (d.closing || d.senderName) {
    let closing = `<div style="margin-top:20pt;">`;
    if (d.closing) closing += `<div>${e(d.closing)}</div>`;
    if (d.senderName) closing += `<div style="margin-top:32pt;">${e(d.senderName)}</div>`;
    closing += `</div>`;
    parts.push(closing);
  }
  if (d.cc) parts.push(`<div style="margin-top:16pt;font-size:0.9em;">CC: ${e(d.cc)}</div>`);
  if (d.enclosures) parts.push(`<div style="margin-top:8pt;font-size:0.9em;">Encl.: ${e(d.enclosures)}</div>`);
  if (d.ps) parts.push(`<div style="margin-top:12pt;font-style:italic;font-size:0.9em;">P.S. ${e(d.ps)}</div>`);

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>${printPageCss(letterSize)}</style></head><body>${parts.join("\n")}</body></html>`;
}
