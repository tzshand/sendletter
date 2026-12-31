import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getCredit, AUTO_CREDIT_CEILING_CENTS } from "@/lib/credit";
import { recentMailings } from "@/lib/api-limits";

// The account's rolling credit: how much unbilled usage it may run up before its card is
// charged (starts at $50, grows 15% as charges go through, up to $1,000 on its own).
// To go higher, POST /api/account/limit-requests.
export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const [{ limitCents, outstandingCents }, mailings] = await Promise.all([getCredit(session.accountId), recentMailings(session.accountId)]);
  return NextResponse.json({ credit_limit_cents: limitCents, outstanding_cents: outstandingCents, auto_ceiling_cents: AUTO_CREDIT_CEILING_CENTS, mailings_last_30_days: mailings });
}
