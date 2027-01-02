import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/cron-auth";
import { runDailyReport } from "@/lib/daily-report";

// Emailed to the owner once a day at 6 pm Toronto time (Canner job "Daily API order report"):
// the live API orders since the last report. Nothing new, nothing sent.
//
//   POST /api/cron/daily-report?dry_run=1   says what it would send and sends nothing.
//
// A failed send leaves the orders unreported, so the next run includes them.
export async function POST(req: Request) {
  if (!cronAuthorized(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const dryRun = Boolean(new URL(req.url).searchParams.get("dry_run"));
    return NextResponse.json({ ok: true, ...(await runDailyReport({ dryRun })) });
  } catch (e) {
    console.error("daily report failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "failed" }, { status: 500 });
  }
}
