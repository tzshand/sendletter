// Rolling credit for API accounts, in the style of ad-platform billing thresholds.
//
//  - Every account has a credit limit: the most unbilled usage we will let it run up.
//    It starts at $50.
//  - A letter that would take unbilled usage over the limit first collects what is
//    owed, by charging the card on file. If that charge fails, the letter is refused.
//    (Whatever is still unbilled at month end is charged by the monthly job.)
//  - Each time a charge that used a good part of the limit goes through, the limit
//    grows 15%, up to $1,000. Reaching $1,000 emails the operator, who decides whether
//    to go higher: the limit then only moves by hand (the Admin tab, or a request).
//
// Usage "outstanding" = live letters billed to no paid invoice and not cancelled.

import { Resend } from "resend";
import { getDb } from "@/lib/db";
import { chargeUsage, type ChargeResult } from "@/lib/invoices";

export const START_CREDIT_CENTS = 5_000; // $50
export const AUTO_CREDIT_CEILING_CENTS = 100_000; // $1,000: automatic growth stops here and the operator is told
export const CREDIT_GROWTH = 1.15;
/** A charge counts towards growth only if it was at least this share of the limit (a $3 month-end bill is not "using" $50). */
export const GROWTH_MIN_SHARE = 0.5;
export const MAX_CREDIT_CENTS = 100_000_000; // $1,000,000: a sanity bound on what anyone may type

const OPERATOR_EMAIL = "colinh.shand@gmail.com";

/** The limit after one step of growth: +15%, to a whole dollar, at least +$1, never past the ceiling. A limit already at or past the ceiling stays. */
export function nextCreditCents(currentCents: number): number {
  if (currentCents >= AUTO_CREDIT_CEILING_CENTS) return currentCents;
  const grown = Math.round((currentCents * CREDIT_GROWTH) / 100) * 100;
  return Math.min(AUTO_CREDIT_CEILING_CENTS, Math.max(currentCents + 100, grown));
}

export async function getCredit(accountId: string): Promise<{ limitCents: number; outstandingCents: number }> {
  const db = getDb();
  const [{ data: acct }, { data: rows }] = await Promise.all([
    db.from("sendletter_accounts").select("credit_limit_cents").eq("id", accountId).single(),
    db.from("sendletter_api_usage").select("amount_cents").eq("account_id", accountId).eq("billed", false).isNull("voided_at"),
  ]);
  return {
    limitCents: Number(acct?.credit_limit_cents ?? START_CREDIT_CENTS),
    outstandingCents: ((rows ?? []) as { amount_cents: number }[]).reduce((s, r) => s + r.amount_cents, 0),
  };
}

/** Charge everything this account owes right now (not claimed by another run). */
export async function collectOutstanding(accountId: string): Promise<ChargeResult> {
  const { data } = await getDb()
    .from("sendletter_api_usage")
    .select("id, created_at")
    .eq("account_id", accountId)
    .eq("billed", false)
    .isNull("voided_at")
    .isNull("invoice_id");
  const rows = (data ?? []) as { id: string; created_at: string }[];
  if (!rows.length) return { ok: false, error: "nothing to bill", skipped: true };
  const times = rows.map((r) => String(r.created_at)).sort();
  return chargeUsage({
    accountId, usageIds: rows.map((r) => r.id), kind: "threshold",
    periodStart: new Date(times[0]), periodEnd: new Date(times[times.length - 1]),
  });
}

/**
 * Called after a successful threshold or monthly charge. Grows the limit 15% if the charge
 * used at least half of it, and tells the operator when it reaches the ceiling. Never throws.
 */
export async function growCreditAfterCharge(accountId: string, chargedSubtotalCents: number): Promise<void> {
  try {
    const db = getDb();
    const { data: acct } = await db.from("sendletter_accounts").select("email, credit_limit_cents, credit_alert_sent_at").eq("id", accountId).single();
    if (!acct) return;
    const limit = Number(acct.credit_limit_cents ?? START_CREDIT_CENTS);
    if (limit >= AUTO_CREDIT_CEILING_CENTS || chargedSubtotalCents < limit * GROWTH_MIN_SHARE) return;
    const next = nextCreditCents(limit);
    await db.from("sendletter_accounts").update({ credit_limit_cents: next }).eq("id", accountId);
    if (next >= AUTO_CREDIT_CEILING_CENTS && !acct.credit_alert_sent_at) {
      await db.from("sendletter_accounts").update({ credit_alert_sent_at: new Date().toISOString() }).eq("id", accountId);
      if (process.env.RESEND_API_KEY) {
        const email = String(acct.email ?? accountId).replace(/[<>&"]/g, "");
        await new Resend(process.env.RESEND_API_KEY).emails.send({
          from: "sendletter <noreply@sendletter.app>",
          to: OPERATOR_EMAIL,
          subject: `Credit limit reached $${AUTO_CREDIT_CEILING_CENTS / 100}: ${email}`,
          html: `<h2>Credit limit reached the automatic ceiling</h2><p><strong>${email}</strong> has paid up to its credit limit repeatedly and is now at <strong>$${(next / 100).toFixed(2)}</strong>. It will not grow further on its own.</p><p>Review the account in the Admin tab (<a href="https://sendletter.app/account/admin">sendletter.app/account/admin</a>) and raise or hold the limit.</p>`,
        });
      }
    }
  } catch (e) {
    console.error("credit growth failed (the charge itself went through):", e instanceof Error ? e.message : e);
  }
}
