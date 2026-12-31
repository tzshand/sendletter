import Link from "next/link";
import { notFound } from "next/navigation";
import { getSession } from "@/lib/auth";
import { isAdmin } from "@/lib/admin";
import { getDb } from "@/lib/db";
import { letterStatus, type LetterStatus } from "@/lib/letters";
import { fulfilUrl } from "@/lib/fulfil-links";
import { fileUrl } from "@/lib/file-links";
import { AUTO_CREDIT_CEILING_CENTS, START_CREDIT_CENTS } from "@/lib/credit";
import { AdminClient, type AdminAccount, type AdminRequest } from "./AdminClient";

export const metadata = { title: "Admin | sendletter", robots: { index: false } };
export const dynamic = "force-dynamic";

const money = (c: number) => `$${(c / 100).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" }) : "");
const STATUSES: LetterStatus[] = ["queued", "printed", "mailed", "cancelled"];
const BADGE: Record<LetterStatus, string> = {
  queued: "bg-amber-50 text-amber-800 border-amber-200",
  printed: "bg-blue-50 text-blue-800 border-blue-200",
  mailed: "bg-green-50 text-green-800 border-green-200",
  cancelled: "bg-gray-100 text-gray-600 border-gray-200",
};
function Stat({ label, value, warn }: { label: string; value: string | number; warn?: boolean }) {
  return (
    <div className={`rounded-xl border bg-white px-4 py-3 ${warn ? "border-amber-300" : "border-gray-200"}`}>
      <div className="text-xs uppercase tracking-wide text-gray-500">{label}</div>
      <div className="text-xl font-bold text-gray-900 mt-0.5">{value}</div>
    </div>
  );
}

type SP = { status?: string; q?: string; source?: string };
type Row = Record<string, unknown>;

// Signed links to an order's print-ready PDFs (the files live under drafts/<id>/, named print.pdf or print-N-of-M.pdf).
function printLinks(o: Row): { href: string; label: string }[] {
  const draftId = String(o.print_files ?? "").split("/")[1];
  if (!draftId) return [];
  const total = Math.max(1, Number(o.mailings) || 1);
  return Array.from({ length: total }, (_, i) => {
    const name = total > 1 ? `print-${i + 1}-of-${total}.pdf` : "print.pdf";
    return { href: fileUrl("", draftId, name), label: total > 1 ? `print ${i + 1}/${total}` : "print.pdf" };
  });
}

// Operator only (the tab is not shown to anyone else, and the page is a 404 for them).
export default async function AdminPage({ searchParams }: { searchParams: Promise<SP> }) {
  const session = await getSession();
  if (!isAdmin(session)) notFound();
  const sp = await searchParams;
  const db = getDb();
  const status = STATUSES.includes(sp.status as LetterStatus) ? (sp.status as LetterStatus) : null;
  const source = sp.source === "web" || sp.source === "api" ? sp.source : "";
  const q = (sp.q ?? "").trim().toLowerCase();
  const now = new Date();
  const since30 = new Date(now.getTime() - 30 * 86400_000).toISOString();

  const [{ data: accts }, { data: usage }, { data: invs }, { data: reqs }, { data: orders }] = await Promise.all([
    db.from("sendletter_accounts").select("id, email, created_at, has_payment_method, credit_limit_cents").order("created_at", { ascending: false }).limit(500),
    db.from("sendletter_api_usage").select("account_id, amount_cents, billed, voided_at, created_at").isNull("voided_at").limit(20000),
    db.from("sendletter_invoices").select("account_id, status, total_cents, created_at, error_message").limit(5000),
    db.from("sendletter_limit_requests").select("id, account_id, requested_daily_cents, expected_volume, reason, created_at").eq("status", "open").order("created_at", { ascending: false }).limit(50),
    db.from("sendletter_orders")
      .select("id, created_at, status, livemode, printed_at, mailed_at, cancelled_at, customer_email, api_account_id, to_name, to_city, to_province, page_count, letter_size, colour, amount_cents, print_files, mailings")
      .eq("livemode", true).order("created_at", { ascending: false }).limit(300),
  ]);

  const outstanding = new Map<string, number>(), letters30 = new Map<string, number>();
  let outstandingAll = 0;
  for (const u of (usage ?? []) as { account_id: string; amount_cents: number; billed: boolean; created_at: string }[]) {
    if (!u.billed) { outstanding.set(u.account_id, (outstanding.get(u.account_id) ?? 0) + u.amount_cents); outstandingAll += u.amount_cents; }
    if (String(u.created_at) >= since30) letters30.set(u.account_id, (letters30.get(u.account_id) ?? 0) + 1);
  }
  const billed = new Map<string, number>();
  const failures = new Map<string, { count: number; lastAt: string; lastError: string }>();
  let failed30 = 0;
  for (const i of (invs ?? []) as { account_id: string; status: string; total_cents: number; created_at: string; error_message: string | null }[]) {
    if (i.status === "paid") billed.set(i.account_id, (billed.get(i.account_id) ?? 0) + i.total_cents);
    if (i.status === "failed") {
      if (String(i.created_at) >= since30) failed30++;
      const f = failures.get(i.account_id) ?? { count: 0, lastAt: "", lastError: "" };
      f.count++;
      if (String(i.created_at) >= f.lastAt) { f.lastAt = String(i.created_at); f.lastError = String(i.error_message ?? ""); }
      failures.set(i.account_id, f);
    }
  }
  const email = new Map(((accts ?? []) as { id: string; email: string }[]).map((a) => [a.id, a.email]));

  const accounts: AdminAccount[] = ((accts ?? []) as Row[]).map((a) => {
    const id = String(a.id), limit = Number(a.credit_limit_cents ?? START_CREDIT_CENTS);
    return { id, email: String(a.email ?? ""), createdAt: String(a.created_at), hasCard: Boolean(a.has_payment_method), limitCents: limit, outstandingCents: outstanding.get(id) ?? 0, letters30: letters30.get(id) ?? 0, lifetimeCents: billed.get(id) ?? 0, failedCharges: failures.get(id)?.count ?? 0, lastFailAt: failures.get(id)?.lastAt ?? "", lastFailError: failures.get(id)?.lastError ?? "", atCeiling: limit >= AUTO_CREDIT_CEILING_CENTS };
  });
  const requests: AdminRequest[] = ((reqs ?? []) as Row[]).map((r) => ({
    id: String(r.id), accountId: String(r.account_id), email: email.get(String(r.account_id)) ?? "", requestedCents: Number(r.requested_daily_cents),
    limitCents: accounts.find((a) => a.id === String(r.account_id))?.limitCents ?? START_CREDIT_CENTS, volume: String(r.expected_volume ?? ""), reason: String(r.reason ?? ""), createdAt: String(r.created_at),
  }));

  const rows = ((orders ?? []) as Row[])
    .map((o) => ({ o, st: letterStatus(o, now) }))
    .filter(({ o, st }) =>
      (!status || st === status) &&
      (!source || (source === "api") === Boolean(o.api_account_id)) &&
      (!q || [o.id, o.to_name, o.to_city, o.customer_email, email.get(String(o.api_account_id))].some((v) => String(v ?? "").toLowerCase().includes(q))))
    .slice(0, 100);
  const queued = ((orders ?? []) as Row[]).filter((o) => letterStatus(o, now) === "queued").length;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-xl font-bold text-gray-900">Admin</h1>
        <p className="text-sm text-gray-500 mt-1">Only you can see this tab.</p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Stat label="Letters to print / mail" value={queued} warn={queued > 0} />
        <Stat label="Unbilled usage" value={money(outstandingAll)} />
        <Stat label="Failed charges (30d)" value={failed30} warn={failed30 > 0} />
        <Stat label="Accounts" value={accounts.length} />
      </div>

      <AdminClient accounts={accounts} requests={requests} />

      <section>
        <h2 className="text-base font-bold text-gray-900 mb-2">Orders <span className="text-xs font-normal text-gray-500">live, web and API, newest 100 of the last 300</span></h2>
        <form className="flex flex-wrap gap-2 mb-3" action="/account/admin">
          <select name="source" defaultValue={source} className="input input-sm w-auto"><option value="">Web + API</option><option value="web">Web only</option><option value="api">API only</option></select>
          <select name="status" defaultValue={status ?? ""} className="input input-sm w-auto"><option value="">Any status</option>{STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}</select>
          <input name="q" defaultValue={sp.q ?? ""} placeholder="Search id, recipient, city, customer" className="input input-sm flex-1 min-w-[220px]" />
          <button className="bg-gray-900 text-white text-sm font-semibold px-4 rounded-lg">Filter</button>
        </form>
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-sm min-w-[960px]">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-gray-500 border-b border-gray-200">
                {["Created", "Customer", "Recipient", "Status", "Pages", "Amount", "Fulfil"].map((h) => <th key={h} className="px-4 py-3 font-semibold">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-400">No orders match.</td></tr>}
              {rows.map(({ o, st }) => {
                const id = String(o.id);
                const who = o.api_account_id ? email.get(String(o.api_account_id)) || "API" : String(o.customer_email || "web");
                return (
                  <tr key={id} className="border-b border-gray-100 last:border-0 align-top">
                    <td className="px-4 py-3 whitespace-nowrap text-gray-600">{day(String(o.created_at))}</td>
                    <td className="px-4 py-3"><div className="text-gray-900 break-all">{who}</div><div className="text-[11px] text-gray-400">{o.api_account_id ? "API" : "Web"} · <span className="font-mono">{id.slice(0, 8)}</span></div></td>
                    <td className="px-4 py-3">{String(o.to_name)}<div className="text-xs text-gray-500">{String(o.to_city)}{o.to_province ? `, ${o.to_province}` : ""}</div></td>
                    <td className="px-4 py-3"><span className={`inline-block text-xs font-semibold border rounded-full px-2 py-0.5 ${BADGE[st]}`}>{st}</span></td>
                    <td className="px-4 py-3 text-gray-600">{String(o.page_count)}</td>
                    <td className="px-4 py-3 whitespace-nowrap">{st === "cancelled" ? <span className="text-gray-400 line-through">{money(Number(o.amount_cents))}</span> : money(Number(o.amount_cents))}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-xs space-x-3">
                      {st !== "cancelled" && st === "queued" && <a href={fulfilUrl("", id, "printed")} className="font-semibold text-brand hover:underline">Mark printed</a>}
                      {st !== "cancelled" && st !== "mailed" && <a href={fulfilUrl("", id, "mailed")} className="font-semibold text-brand hover:underline">Mark mailed</a>}
                      {printLinks(o).map((l) => <a key={l.href} href={l.href} className="text-gray-500 hover:text-gray-800 hover:underline">{l.label}</a>)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray-400 mt-3">
          Health: <Link href="/api/health" className="underline">/api/health</Link>. The monthly charge job runs on the 1st; a failed charge emails you.
        </p>
      </section>
    </div>
  );
}
