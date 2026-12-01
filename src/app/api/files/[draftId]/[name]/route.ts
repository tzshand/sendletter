import { getDraftFile, DraftStoreError, isDraftId } from "@/lib/draft-store";
import { verifyFile } from "@/lib/file-links";

// Serves one staged file (PDF, original document) to a signed link from an email.
// Read-only. The link is the credential, so nothing is cached or indexed.

const text = (status: number, body: string) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });

export async function GET(req: Request, ctx: { params: Promise<{ draftId: string; name: string }> }) {
  const { draftId, name } = await ctx.params;
  const u = new URL(req.url);
  if (!isDraftId(draftId)) return text(404, "Not found.");
  const v = verifyFile({ draftId, name, e: u.searchParams.get("e"), s: u.searchParams.get("s") });
  if (!v.ok) return text(v.reason === "This link has expired." ? 410 : 403, v.reason);

  let data: Buffer | null;
  try {
    data = await getDraftFile(draftId, name);
  } catch (e) {
    console.error("file link: store unreachable:", e instanceof DraftStoreError ? e.message : e);
    return new Response("Temporarily unavailable. Please try again in a minute.", { status: 503, headers: { "retry-after": "30", "cache-control": "no-store" } });
  }
  if (!data) return text(404, "This file is no longer available.");

  const pdf = name.endsWith(".pdf");
  const shown = name.replace(/^original-/, "");
  return new Response(new Uint8Array(data), {
    headers: {
      "content-type": pdf ? "application/pdf" : name.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream",
      // PDFs open in the browser; everything else downloads (and an HTML letter, which is
      // untrusted markup, can never run script on this origin).
      "content-disposition": `${pdf ? "inline" : "attachment"}; filename="${shown.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
      "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: https:",
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex",
      "x-content-type-options": "nosniff",
    },
  });
}
