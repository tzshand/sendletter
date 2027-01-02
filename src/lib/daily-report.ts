// One email a day, at 6 pm Toronto time, listing the live API orders that came in since the last
// report (instead of one email per letter). No new orders, no email.
//
// An order is "reported" once its reported_at is set, which happens only after the email has gone, so
// a failed send is simply retried by the next run and nothing is ever missed or listed twice.
// Web orders keep their own email at checkout; test-mode letters are never listed.

import { Resend } from "resend";
import { getDb } from "./db";
import { fileUrl, LINKABLE } from "./file-links";
import { fulfilUrl } from "./fulfil-links";
import { listDraftFiles } from "./draft-store";
import { SIZE_LABELS, formatCents, type LetterSize } from "./pricing";
import { escapeHtml } from "./sanitize";

const eh = escapeHtml;
const ORIGIN = "https://sendletter.app";
const INTERNAL_EMAIL = "colinh.shand@gmail.com";
/** Orders shown in full; the rest are counted and left to the admin page (Gmail clips long emails). */
export const REPORT_MAX_ROWS = 60;

type Row = Record<string, unknown>;

const COLUMNS =
  "id, created_at, status, cancelled_at, api_account_id, to_name, to_city, to_province, page_count, letter_mode, letter_size, colour, duplex, mailings, stamps, amount_cents, print_files";

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-CA", { timeZone: "America/Toronto", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export type DailyReport = { subject: string; html: string; orderIds: string[]; count: number; totalCents: number };

/** The unreported live API orders, oldest first. */
async function unreported(): Promise<Row[]> {
  const { data } = await getDb()
    .from("sendletter_orders")
    .select(COLUMNS)
    .eq("livemode", true)
    .isNull("reported_at")
    .order("created_at", { ascending: true })
    .limit(2000);
  return ((data ?? []) as Row[]).filter((o) => o.api_account_id);
}

async function filesOf(o: Row): Promise<{ href: string; label: string }[]> {
  // Print orders record where their files are; formatted (HTML) and .docx orders keep theirs under the order id.
  const draftId = String(o.print_files ?? "").split("/")[1] || String(o.id);
  let names: string[] = [];
  try {
    names = (await listDraftFiles(draftId)).filter((f) => f.size > 0).map((f) => f.name).filter((n) => LINKABLE.test(n));
  } catch {
    // The store is unreachable: fall back to the names a print order normally has.
    const total = Math.max(1, Number(o.mailings) || 1);
    names = Array.from({ length: total }, (_, i) => (total > 1 ? `print-${i + 1}-of-${total}.pdf` : "print.pdf"));
  }
  const rank = (n: string) => (n.startsWith("print") ? 0 : n.startsWith("original-") ? 1 : 2);
  return names
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((n) => ({ href: fileUrl(ORIGIN, draftId, n), label: n.replace(/^original-/, "original: ").replace(/^print-(\d+)-of-(\d+)\.pdf$/, "print $1/$2").replace(/^print\.pdf$/, "print.pdf") }));
}

export async function buildDailyReport(): Promise<DailyReport | null> {
  const orders = await unreported();
  if (!orders.length) return null;

  const db = getDb();
  const ids = [...new Set(orders.map((o) => String(o.api_account_id)))];
  const { data: accts } = await db.from("sendletter_accounts").select("id, email").in("id", ids);
  const email = new Map(((accts ?? []) as Row[]).map((a) => [String(a.id), String(a.email ?? "")]));

  const isCancelled = (o: Row) => o.status === "cancelled" || Boolean(o.cancelled_at);
  // Cancelled orders first (they must not be printed), then by customer, then by time.
  const sorted = [...orders].sort((a, b) => Number(isCancelled(b)) - Number(isCancelled(a)) || (email.get(String(a.api_account_id)) ?? "").localeCompare(email.get(String(b.api_account_id)) ?? "") || String(a.created_at).localeCompare(String(b.created_at)));
  const shown = sorted.slice(0, REPORT_MAX_ROWS);
  const hidden = sorted.length - shown.length;

  // File links for the orders shown, a few store calls at a time.
  const links = new Map<string, { href: string; label: string }[]>();
  for (let i = 0; i < shown.length; i += 10) {
    await Promise.all(shown.slice(i, i + 10).map(async (o) => { links.set(String(o.id), await filesOf(o)); }));
  }

  const live = orders.filter((o) => !isCancelled(o));
  const totalCents = live.reduce((s, o) => s + Number(o.amount_cents ?? 0), 0);
  const cancelled = orders.length - live.length;
  const accountsN = new Set(orders.map((o) => String(o.api_account_id))).size;

  let lastAcct = "";
  const rows = shown.map((o) => {
    const id = String(o.id);
    const acct = email.get(String(o.api_account_id)) || "(unknown account)";
    const cancelledRow = isCancelled(o);
    const size = SIZE_LABELS[(o.letter_size as LetterSize) ?? "standard"] ?? String(o.letter_size);
    const spec = `${o.colour ? "COLOUR" : "B&amp;W"} · ${o.duplex === false ? "single-sided" : "double-sided"} · ${eh(size)} · ${Number(o.page_count) || 1} page${Number(o.page_count) === 1 ? "" : "s"}${Number(o.mailings) > 1 ? ` · ${Number(o.mailings)} mailings` : ""}${o.stamps ? ` · ${Number(o.stamps)} stamp${Number(o.stamps) === 1 ? "" : "s"}` : ""}`;
    const fl = links.get(id) ?? [];
    const fileLinks = fl.length
      ? fl.map((f) => `<a href="${eh(f.href)}" style="color:#F0513C;">${eh(f.label)}</a>`).join(" · ")
      : `<span style="color:#b3261e;">no files saved${String(o.letter_mode) === "formatted" ? " (HTML letter: print from the admin page)" : ""}</span>`;
    const note = String(o.letter_mode) === "formatted" ? `<div style="color:#b3261e;font-size:11px;">formatted letter: check the page count when printing</div>` : "";
    const head = acct !== lastAcct && !cancelledRow ? `<tr><td colspan="2" style="padding:14px 0 4px;font-weight:700;border-bottom:1px solid #e5e5e5;">${eh(acct)}</td></tr>` : "";
    if (!cancelledRow) lastAcct = acct;
    const actions = cancelledRow
      ? ""
      : `<div style="margin-top:3px;font-size:12px;"><a href="${eh(fulfilUrl(ORIGIN, id, "printed"))}" style="color:#F0513C;">mark printed</a> · <a href="${eh(fulfilUrl(ORIGIN, id, "mailed"))}" style="color:#F0513C;">mark mailed</a></div>`;
    return `${head}<tr><td style="padding:7px 10px 7px 0;vertical-align:top;width:70px;font-size:12px;color:#666;">${eh(when(String(o.created_at)))}<br/>${formatCents(Number(o.amount_cents ?? 0))}</td>
<td style="padding:7px 0;vertical-align:top;border-bottom:1px solid #f0f0f0;${cancelledRow ? "background:#fdecea;" : ""}">${cancelledRow ? `<strong style="color:#b3261e;">CANCELLED: do not print</strong> ` : ""}<strong>${eh(String(o.to_name ?? ""))}</strong>, ${eh(String(o.to_city ?? ""))}, ${eh(String(o.to_province ?? ""))}<br/><span style="font-size:12px;color:#555;">${spec}</span>${note}<div style="margin-top:3px;font-size:12px;">${fileLinks}</div>${actions}<div style="font-size:10px;color:#aaa;font-family:monospace;">${eh(id)}</div></td></tr>`;
  }).join("");

  const more = hidden > 0 ? `<p style="font-size:13px;">…and <strong>${hidden} more</strong> not listed here. They are all in <a href="${ORIGIN}/account/admin" style="color:#F0513C;">the admin tab</a>, with print links.</p>` : "";
  const first = when(String(orders[0].created_at));
  const html = `<h2 style="margin:0 0 6px;">API orders since ${eh(first)}</h2>
<p style="margin:0 0 12px;font-size:14px;color:#444;"><strong>${live.length}</strong> letter${live.length === 1 ? "" : "s"} to print from <strong>${accountsN}</strong> customer${accountsN === 1 ? "" : "s"}, ${formatCents(totalCents)} in all${cancelled ? `, plus <strong style="color:#b3261e;">${cancelled} cancelled</strong>` : ""}.</p>
<table style="width:100%;border-collapse:collapse;font-size:13px;">${rows}</table>
${more}
<p style="font-size:11px;color:#999;margin-top:18px;">Each letter's full breakdown (stamps, sheets, address help) is on the admin page. Links expire after 60 days. The next report goes out at 6 pm tomorrow if there are new orders.</p>`;

  return {
    subject: `API orders: ${live.length} to print${cancelled ? `, ${cancelled} cancelled` : ""} (${formatCents(totalCents)})`,
    html,
    orderIds: orders.map((o) => String(o.id)),
    count: orders.length,
    totalCents,
  };
}

/** Builds and sends the report, then marks its orders reported. Returns what it did. */
export async function runDailyReport(opts: { dryRun?: boolean } = {}): Promise<{ sent: boolean; orders: number; subject?: string; reason?: string }> {
  const report = await buildDailyReport();
  if (!report) return { sent: false, orders: 0, reason: "no new orders" };
  if (opts.dryRun) return { sent: false, orders: report.count, subject: report.subject, reason: "dry run" };
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("RESEND_API_KEY is not set: the daily report was not sent");
  const { error } = await new Resend(key).emails.send({ from: "sendletter <noreply@sendletter.app>", to: INTERNAL_EMAIL, subject: report.subject, html: report.html });
  if (error) throw new Error(`daily report email failed: ${(error as { message?: string }).message ?? "unknown error"}`);
  // Only now are they reported. An order that arrived while we were sending is not in orderIds, so it waits for tomorrow.
  await getDb().from("sendletter_orders").update({ reported_at: new Date().toISOString() }).in("id", report.orderIds);
  return { sent: true, orders: report.count, subject: report.subject };
}
