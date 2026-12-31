import { NextResponse } from "next/server";
import { withApi, apiError, readJsonObject } from "@/lib/api-route";
import { validIdempotencyKey } from "@/lib/idempotency";
import { createLetter, createWithIdempotency, MAX_BATCH } from "@/lib/letter-create";
import { alertBatchChargeFailed, batchAllowanceCents, collectOutstanding, getCredit } from "@/lib/credit";

// POST /api/v1/letters/batch
//
// Send many letters in one request. A batch counts as ONE request against your
// rate limit, however many letters it holds, which is how to send in bulk without
// ever being rate limited. Each letter is created exactly as POST /api/v1/letters
// would create it (same validation, volume pricing, credit limit, webhooks), one
// after another, so letter 40 of a batch is priced after letters 1 to 39.
//
//   Idempotency-Key (required): the batch's key. Item i is created under the key
//   "<key>:<i>", so re-sending the same batch after a timeout or a crash creates
//   only the letters that were not created the first time, and replays the rest.
//
// The response is 200 with a result per letter, in order. A letter that fails
// (bad address, credit limit reached, ...) does not stop the others.

/** Stop starting new letters after this long, so the request answers before a proxy gives up. */
const TIME_BUDGET_MS = 45_000;

type Result =
  | { index: number; status: "created" | "replayed"; letter: unknown }
  | { index: number; status: "error"; http_status: number; code: string; error: string }
  | { index: number; status: "not_processed"; code: "batch_time_budget"; error: string };

export async function POST(req: Request) {
  return withApi(req, async (caller) => {
    const key = req.headers.get("idempotency-key");
    if (key === null) {
      return apiError(400, "Idempotency-Key is required on a batch. Item i is created under \"<key>:<i>\", so the same batch can be re-sent safely.", "idempotency_key_required");
    }
    if (!validIdempotencyKey(key) || key.length > 240) {
      return apiError(400, "Idempotency-Key must be 1 to 240 printable characters with no spaces (a UUID works well).", "invalid_idempotency_key");
    }

    const parsed = await readJsonObject(req);
    if (!parsed.ok) return parsed.res;
    const letters = parsed.body.letters;
    if (!Array.isArray(letters) || letters.length === 0) {
      return apiError(400, `letters must be a non-empty array (up to ${MAX_BATCH} letters per batch)`, "invalid_batch");
    }
    if (letters.length > MAX_BATCH) {
      return apiError(400, `A batch holds at most ${MAX_BATCH} letters; send ${Math.ceil(letters.length / MAX_BATCH)} batches (one request each) instead.`, "batch_too_large");
    }

    const started = Date.now();

    // A batch's total is known up front. If it takes the account past its credit limit, price it
    // exactly (nothing is created), let it run under that allowance, and charge the card ONCE at the
    // end instead of in steps of the limit. Each later letter in a volume tier only gets cheaper, so
    // pricing them in order is an upper bound. (Test keys are never billed.)
    let allowance = 0;
    if (caller.livemode) {
      const credit = await getCredit(caller.accountId);
      let offset = 0;
      let total = 0;
      for (const item of letters) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        if (Date.now() - started > TIME_BUDGET_MS / 3) { total = Infinity; break; } // too slow to price ahead: fall back to the limit
        try {
          const r = await createLetter(caller, item as Record<string, unknown>, { quoteOnly: true, priorOffset: offset });
          if (r.status !== 200) continue; // it will fail the same way for real, and be reported then
          const j = await r.json();
          total += Number(j.amount_cents) || 0;
          offset += Number(j.mailings) || 1;
        } catch (e) {
          if (e instanceof Error && e.name === "DbConnectionError") throw e;
        }
      }
      if (Number.isFinite(total)) allowance = batchAllowanceCents(credit.limitCents, credit.outstandingCents, total);
    }

    const results: Result[] = [];
    for (let i = 0; i < letters.length; i++) {
      if (Date.now() - started > TIME_BUDGET_MS) {
        results.push({ index: i, status: "not_processed", code: "batch_time_budget", error: "Not started: the batch ran out of time. Send the same batch again with the same Idempotency-Key to create the rest." });
        continue;
      }
      const item = letters[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        results.push({ index: i, status: "error", http_status: 400, code: "invalid_body", error: "Each letter must be an object" });
        continue;
      }
      let res: Response;
      try {
        res = await createWithIdempotency(caller, item as Record<string, unknown>, `${key}:${i}`, { allowanceCents: allowance });
      } catch (e) {
        // A dead database must not be reported as a bad letter: stop here and let the caller retry the batch.
        if (e instanceof Error && e.name === "DbConnectionError") throw e;
        console.error("batch item failed:", e);
        results.push({ index: i, status: "error", http_status: 500, code: "internal_error", error: "Internal error creating this letter. Re-send the batch; created letters are not duplicated." });
        continue;
      }
      const j = await res.json().catch(() => ({}));
      if (res.status === 200) {
        results.push({ index: i, status: res.headers.get("idempotent-replayed") === "true" ? "replayed" : "created", letter: j });
      } else {
        results.push({ index: i, status: "error", http_status: res.status, code: String(j.code ?? "error"), error: String(j.error ?? "Failed") });
        // Once the credit limit is hit every later letter would fail the same way: say so once and stop spending time.
        if (j.code === "credit_limit_exceeded" || j.code === "payment_failed") {
          for (let k = i + 1; k < letters.length; k++) {
            results.push({ index: k, status: "error", http_status: res.status, code: String(j.code), error: String(j.error) });
          }
          break;
        }
      }
    }

    // One charge for the whole batch (and anything owed before it).
    let charge: { status: "succeeded" | "failed"; amount_cents?: number; invoice_id?: string; error?: string } | undefined;
    if (allowance > 0) {
      const c = await collectOutstanding(caller.accountId);
      if (c.ok) charge = { status: "succeeded", amount_cents: c.totalCents, invoice_id: c.invoiceId };
      else if (!c.skipped) {
        const owed = (await getCredit(caller.accountId)).outstandingCents;
        charge = { status: "failed", amount_cents: owed, error: c.error };
        await alertBatchChargeFailed(caller.accountId, owed, c.error);
      }
    }

    return NextResponse.json({
      object: "batch",
      total: letters.length,
      created: results.filter((r) => r.status === "created").length,
      replayed: results.filter((r) => r.status === "replayed").length,
      failed: results.filter((r) => r.status === "error").length,
      not_processed: results.filter((r) => r.status === "not_processed").length,
      ...(charge ? { charge } : {}),
      results,
    });
  });
}
