"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export type AdminAccount = {
  id: string; email: string; createdAt: string; hasCard: boolean; limitCents: number; outstandingCents: number;
  letters30: number; lifetimeCents: number; atCeiling: boolean;
  failedCharges: number; lastFailAt: string; lastFailError: string;
};
export type AdminRequest = { id: string; accountId: string; email: string; requestedCents: number; limitCents: number; volume: string; reason: string; createdAt: string };

const money = (c: number) => `$${(c / 100).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { dateStyle: "medium" });

export function AdminClient({ accounts, requests }: { accounts: AdminAccount[]; requests: AdminRequest[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [edit, setEdit] = useState<Record<string, string>>({});

  async function call(key: string, url: string, init: RequestInit, ok: string) {
    setBusy(key); setMsg(null);
    try {
      const r = await fetch(url, { ...init, headers: { "Content-Type": "application/json" } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg({ kind: "err", text: j.error ?? "Something went wrong." }); return; }
      setMsg({ kind: "ok", text: ok }); router.refresh();
    } finally { setBusy(null); }
  }

  return (
    <div className="space-y-8">
      {msg && <p className={`text-sm rounded-lg px-3 py-2 border ${msg.kind === "ok" ? "bg-green-50 border-green-200 text-green-800" : "bg-red-50 border-red-200 text-red-800"}`}>{msg.text}</p>}

      <section>
        <h2 className="text-base font-bold text-gray-900 mb-2">Credit limit requests {requests.length > 0 && <span className="text-xs font-semibold bg-amber-100 text-amber-800 rounded-full px-2 py-0.5 ml-1">{requests.length} open</span>}</h2>
        {requests.length === 0 ? <p className="text-sm text-gray-500">None open.</p> : (
          <ul className="space-y-3">
            {requests.map((r) => (
              <li key={r.id} className="rounded-xl border border-gray-200 bg-white p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="font-semibold text-gray-900">{r.email} <span className="font-normal text-gray-500">asks for {money(r.requestedCents)}</span></p>
                    <p className="text-xs text-gray-500 mt-0.5">Now {money(r.limitCents)} · {day(r.createdAt)}{r.volume ? ` · ${r.volume}` : ""}</p>
                    <p className="text-sm text-gray-700 mt-2 whitespace-pre-line">{r.reason}</p>
                  </div>
                  <div className="flex gap-2">
                    <button disabled={busy !== null} onClick={() => call(`a-${r.id}`, "/api/admin/limit-requests", { method: "POST", body: JSON.stringify({ id: r.id, action: "approve" }) }, `Limit set to ${money(r.requestedCents)} for ${r.email}. Reply to their email to let them know.`)} className="text-sm font-semibold bg-gray-900 text-white rounded-lg px-4 py-2 disabled:opacity-50">Approve</button>
                    <button disabled={busy !== null} onClick={() => call(`d-${r.id}`, "/api/admin/limit-requests", { method: "POST", body: JSON.stringify({ id: r.id, action: "dismiss" }) }, "Request dismissed.")} className="text-sm font-semibold border border-gray-300 text-gray-700 rounded-lg px-4 py-2 disabled:opacity-50">Dismiss</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="text-base font-bold text-gray-900 mb-2">Accounts</h2>
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-sm min-w-[860px]">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-gray-500 border-b border-gray-200">
                {["Account", "Joined", "Card", "Not yet charged", "Credit limit", "Letters (30d)", "Billed to date", "Failed attempts"].map((h) => <th key={h} className="px-4 py-3 font-semibold">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.id} className="border-b border-gray-100 last:border-0 align-top">
                  <td className="px-4 py-3"><div className="text-gray-900">{a.email || "(no email)"}</div><div className="font-mono text-[11px] text-gray-400">{a.id.slice(0, 8)}</div></td>
                  <td className="px-4 py-3 whitespace-nowrap text-gray-600">{day(a.createdAt)}</td>
                  <td className="px-4 py-3">{a.hasCard ? "Yes" : <span className="text-gray-400">No</span>}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{money(a.outstandingCents)}</td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <span className="text-gray-500">$</span>
                      <input value={edit[a.id] ?? String(a.limitCents / 100)} onChange={(e) => setEdit({ ...edit, [a.id]: e.target.value })} inputMode="decimal" aria-label={`Credit limit for ${a.email}`} className="input input-sm w-24" />
                      {edit[a.id] !== undefined && edit[a.id] !== String(a.limitCents / 100) && (
                        <button disabled={busy !== null} onClick={() => call(`s-${a.id}`, "/api/admin/accounts", { method: "PATCH", body: JSON.stringify({ account_id: a.id, credit_limit_dollars: Number(edit[a.id]) }) }, `Credit limit saved for ${a.email}.`)} className="text-xs font-semibold bg-gray-900 text-white rounded-md px-2.5 py-1.5 disabled:opacity-50">Save</button>
                      )}
                    </div>
                    {a.atCeiling && <div className="text-[11px] text-amber-700 mt-1">at the $1,000 ceiling</div>}
                  </td>
                  <td className="px-4 py-3">{a.letters30}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{money(a.lifetimeCents)}</td>
                  <td className="px-4 py-3 max-w-[260px]">
                    {a.failedCharges === 0 ? <span className="text-gray-300">-</span> : (
                      <div>
                        <span className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-full px-2 py-0.5">{a.failedCharges} failed</span>
                        <div className="text-[11px] text-gray-500 mt-1">last {day(a.lastFailAt)}</div>
                        {a.lastFailError && <div className="text-[11px] text-gray-500 break-words">{a.lastFailError.slice(0, 160)}</div>}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
