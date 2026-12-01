// Signed links to the files staged for an order (the letter PDF, the print-ready
// PDFs, the customer's original), so emails carry a link instead of an attachment.
//
// The files live in the project files store, which is private; /api/files/...
// reads one and sends it, but only for a link signed with the server's secret and
// not yet expired. A link is read-only and per file. It expires with the
// retention window (lib/draft-store.ts), after which the file is gone anyway.

import { createHmac, timingSafeEqual } from "crypto";
import { DRAFT_RETENTION_DAYS } from "./draft-store";

export const FILE_LINK_TTL_DAYS = DRAFT_RETENTION_DAYS;

/** The only files a link can reach (never letter.json, which holds the letter's text). */
export const LINKABLE = /^(letter\.pdf|letter\.html|print[A-Za-z0-9._-]*\.pdf|original-[A-Za-z0-9._-]+)$/;

function secret(): string {
  const s = process.env.FILE_LINK_SECRET || process.env.FULFIL_SECRET || process.env.CRON_SECRET || process.env.JWT_SECRET;
  if (!s) throw new Error("FILE_LINK_SECRET (or FULFIL_SECRET / CRON_SECRET / JWT_SECRET) is not set");
  return s;
}

const sign = (draftId: string, name: string, exp: number) =>
  createHmac("sha256", secret()).update(`file.${draftId}.${name}.${exp}`).digest("hex");

export function fileUrl(origin: string, draftId: string, name: string, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + FILE_LINK_TTL_DAYS * 86400;
  return `${origin}/api/files/${encodeURIComponent(draftId)}/${encodeURIComponent(name)}?e=${exp}&s=${sign(draftId, name, exp)}`;
}

export function verifyFile(
  p: { draftId: string; name: string; e?: string | null; s?: string | null },
  now = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  if (!LINKABLE.test(p.name)) return { ok: false, reason: "Unknown file." };
  if (!p.e || !p.s) return { ok: false, reason: "Incomplete link." };
  const exp = Number(p.e);
  if (!Number.isFinite(exp) || exp * 1000 < now) return { ok: false, reason: "This link has expired." };
  const want = Buffer.from(sign(p.draftId, p.name, exp), "hex");
  const got = Buffer.from(p.s, "hex");
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "Bad signature." };
  return { ok: true };
}
