import { NextResponse } from "next/server";
import { Resend } from "resend";
import { getSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { getCredit, MAX_CREDIT_CENTS } from "@/lib/credit";
import { escapeHtml, stripControl } from "@/lib/sanitize";

const INTERNAL_EMAIL = "colinh.shand@gmail.com";

// A request to raise the credit limit. It is stored and emailed to us; we raise it from
// the Admin tab (or by hand: sendletter_accounts.credit_limit_cents) and reply.
export async function POST(req: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => ({}));

  const cents = Math.round(Number(body?.requested_credit_dollars ?? body?.requested_daily_dollars) * 100);
  const volume = stripControl(String(body?.expected_volume ?? "")).trim().slice(0, 300);
  const reason = stripControl(String(body?.reason ?? "")).trim().slice(0, 2000);
  const { limitCents } = await getCredit(session.accountId);
  if (!Number.isFinite(cents) || cents <= limitCents || cents > MAX_CREDIT_CENTS) {
    return NextResponse.json({ error: `Ask for more than your current credit limit of $${(limitCents / 100).toFixed(2)}.` }, { status: 400 });
  }
  if (reason.length < 10) {
    return NextResponse.json({ error: "Tell us briefly what you are sending, so we can approve it quickly." }, { status: 400 });
  }

  const db = getDb();
  const { data: acct } = await db.from("sendletter_accounts").select("email").eq("id", session.accountId).single();
  const { error } = await db.from("sendletter_limit_requests").insert({
    account_id: session.accountId, requested_daily_cents: cents, expected_volume: volume || null, reason,
  });
  if (error) return NextResponse.json({ error: "Could not save your request. Please email support@sendletter.app." }, { status: 500 });

  try {
    if (process.env.RESEND_API_KEY) {
      await new Resend(process.env.RESEND_API_KEY).emails.send({
        from: "sendletter <noreply@sendletter.app>",
        to: INTERNAL_EMAIL,
        replyTo: acct?.email || undefined,
        subject: `Credit limit request: $${(cents / 100).toFixed(2)} from ${acct?.email ?? session.accountId}`,
        html: `<h2>Credit limit increase request</h2>
<p><strong>Account:</strong> ${escapeHtml(acct?.email ?? "")} (${escapeHtml(session.accountId)})</p>
<p><strong>Current limit:</strong> $${(limitCents / 100).toFixed(2)}<br/><strong>Requested:</strong> $${(cents / 100).toFixed(2)}</p>
<p><strong>Expected volume:</strong> ${escapeHtml(volume || "(not given)")}</p>
<p><strong>What they send:</strong><br/>${escapeHtml(reason).replace(/\n/g, "<br/>")}</p>
<p style="color:#888;font-size:12px;">To approve: open the Admin tab (sendletter.app/account/admin), set this account\u0027s credit limit, then reply to this email.</p>`,
      });
    }
  } catch (e) {
    console.error("limit request email failed (request is saved):", e);
  }
  return NextResponse.json({ ok: true });
}
