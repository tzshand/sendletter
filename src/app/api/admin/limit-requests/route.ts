import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { isAdmin } from "@/lib/admin";
import { getDb } from "@/lib/db";

// Operator only. Approve a customer's credit-limit request (sets their limit to what they
// asked for) or dismiss it. The customer is not emailed: reply to the request email.
export async function POST(req: Request) {
  const session = await getSession();
  if (!isAdmin(session)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const id = String(body?.id ?? "");
  const action = body?.action === "approve" ? "approve" : body?.action === "dismiss" ? "dismiss" : null;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !action) return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const db = getDb();
  const { data: r } = await db.from("sendletter_limit_requests").select("id, account_id, requested_daily_cents, status").eq("id", id).maybeSingle();
  if (!r || r.status !== "open") return NextResponse.json({ error: "That request is not open." }, { status: 409 });
  if (action === "approve") {
    await db.from("sendletter_accounts").update({ credit_limit_cents: Number(r.requested_daily_cents), credit_alert_sent_at: null }).eq("id", r.account_id);
  }
  await db.from("sendletter_limit_requests").update({ status: action === "approve" ? "approved" : "dismissed" }).eq("id", id);
  return NextResponse.json({ ok: true, status: action === "approve" ? "approved" : "dismissed" });
}
