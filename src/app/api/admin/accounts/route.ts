import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { isAdmin } from "@/lib/admin";
import { getDb } from "@/lib/db";
import { MAX_CREDIT_CENTS } from "@/lib/credit";

// Operator only. Set an account's credit limit. Clearing credit_alert_sent_at re-arms the
// "reached $1,000" alert, which only fires on the way up.
export async function PATCH(req: Request) {
  const session = await getSession();
  if (!isAdmin(session)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const id = String(body?.account_id ?? "");
  const cents = Math.round(Number(body?.credit_limit_dollars) * 100);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Unknown account." }, { status: 400 });
  if (!Number.isFinite(cents) || cents < 100 || cents > MAX_CREDIT_CENTS) {
    return NextResponse.json({ error: "Enter a credit limit between $1 and $1,000,000." }, { status: 400 });
  }
  const { data } = await getDb().from("sendletter_accounts").update({ credit_limit_cents: cents, credit_alert_sent_at: null }).eq("id", id).select("id").maybeSingle();
  if (!data) return NextResponse.json({ error: "Unknown account." }, { status: 404 });
  return NextResponse.json({ ok: true, credit_limit_cents: cents });
}
