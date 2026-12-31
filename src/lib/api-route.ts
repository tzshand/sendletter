// Shared plumbing for the authenticated /api/v1 endpoints: key check, per-key
// rate limit, and one error shape ({ error, code }) with the right status codes.

import { NextResponse } from "next/server";
import { validateApiKey, ApiAuthError, type ApiCaller } from "./api-auth";
import { checkRate, rateHeaders } from "./rate-limit";
import { DbConnectionError } from "./db";

export type ApiHandler = (caller: ApiCaller, headers: Record<string, string>) => Promise<Response>;

export const apiError = (status: number, error: string, code: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  NextResponse.json({ error, code, ...extra }, { status, headers });

// The app is one process with limited memory, and a request body is held several times over while it is
// handled (the text, the parsed JSON, the decoded files, the PDFs built from them). One 540 MB batch once
// made the server run out of memory and restart, taking every customer's requests down with it. So:
//   - a request body may be at most MAX_REQUEST_BYTES (a 40 MB file is ~53 MB as base64, so this fits one
//     maximum-size letter, or a batch of that size);
//   - all requests in flight at once may hold at most BODY_BUDGET_BYTES between them; past that a request is
//     told to retry in a few seconds (503 server_busy) instead of risking everyone's memory.
export const MAX_REQUEST_BYTES = 56 * 1024 * 1024;
export const BODY_BUDGET_BYTES = 120 * 1024 * 1024;
const UNKNOWN_LENGTH_RESERVE = 16 * 1024 * 1024;
let bodyBytesInFlight = 0;

const tooLarge = (headers: Record<string, string> = {}) =>
  apiError(413, `The request is larger than ${MAX_REQUEST_BYTES / 1024 / 1024} MB. Send fewer letters per batch (a batch of large files should hold only a handful; send several batches, one after another).`, "payload_too_large", { max_request_bytes: MAX_REQUEST_BYTES }, headers);

/** Claim memory for a request's body (see above). Call `release` when the request is done. */
export function reserveBody(req: Request, headers: Record<string, string> = {}): { ok: true; release: () => void } | { ok: false; res: Response } {
  const none = { ok: true as const, release: () => undefined };
  if (req.method !== "POST" && req.method !== "PUT" && req.method !== "PATCH") return none;
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) return { ok: false, res: tooLarge(headers) };
  const want = Number.isFinite(declared) && declared > 0 ? declared : UNKNOWN_LENGTH_RESERVE; // streamed with no length: reserve a middling amount (the read itself is still capped at MAX_REQUEST_BYTES)
  if (bodyBytesInFlight > 0 && bodyBytesInFlight + want > BODY_BUDGET_BYTES) {
    return { ok: false, res: apiError(503, "The server is busy handling other large requests. Retry in a few seconds.", "server_busy", {}, { ...headers, "Retry-After": "5" }) };
  }
  bodyBytesInFlight += want;
  let done = false;
  return { ok: true, release: () => { if (!done) { done = true; bodyBytesInFlight -= want; } } };
}

export async function withApi(req: Request, handler: ApiHandler): Promise<Response> {
  let hdrs: Record<string, string> = {};
  let release: () => void = () => undefined;
  try {
    const caller = await validateApiKey(req);
    const rate = checkRate(caller.keyId);
    hdrs = rateHeaders(rate);
    if (!rate.ok) return apiError(429, "Too many requests. Slow down and retry after the delay in Retry-After.", "rate_limited", {}, hdrs);
    const slot = reserveBody(req, hdrs);
    if (!slot.ok) return slot.res;
    release = slot.release;
    const res = await handler(caller, hdrs);
    for (const [k, v] of Object.entries(hdrs)) res.headers.set(k, v);
    return res;
  } catch (e) {
    if (e instanceof ApiAuthError) return apiError(e.status, e.message, e.code, {}, hdrs);
    if (e instanceof DbConnectionError) {
      console.error("API: database unreachable:", e.message);
      return apiError(503, "Service temporarily unavailable. Please retry.", "service_unavailable", {}, { ...hdrs, "Retry-After": "30" });
    }
    console.error("API error:", e);
    return apiError(500, "Internal server error", "internal_error", {}, hdrs);
  } finally {
    release();
  }
}

/** The request body as text, refusing to hold more than MAX_REQUEST_BYTES (the declared length cannot be trusted). */
async function readBodyText(req: Request): Promise<{ ok: true; text: string } | { ok: false }> {
  if (!req.body) return { ok: true, text: "" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BYTES) { await reader.cancel().catch(() => undefined); return { ok: false }; }
    chunks.push(value);
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
}

export const MAX_JSON_DEPTH = 32;

/** Deepest nesting of objects and arrays in a parsed JSON value, counted without recursion. */
export function jsonDepth(v: unknown): number {
  let max = 0;
  const stack: [unknown, number][] = [[v, 1]];
  while (stack.length) {
    const [x, d] = stack.pop()!;
    if (x && typeof x === "object") {
      if (d > max) max = d;
      if (max > MAX_JSON_DEPTH) return max; // no need to walk further
      for (const c of Array.isArray(x) ? x : Object.values(x as object)) stack.push([c, d + 1]);
    }
  }
  return max;
}

/**
 * Read a request body as a JSON object. Refuses bad JSON, non-objects, and nesting deeper than
 * MAX_JSON_DEPTH (a few thousand levels of nesting would otherwise overflow the stack in
 * recursive code further down and surface as a 500).
 */
export async function readJsonObject(req: Request, headers: Record<string, string> = {}):
  Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; res: Response }> {
  let body: unknown;
  const read = await readBodyText(req);
  if (!read.ok) return { ok: false, res: tooLarge(headers) };
  try {
    body = JSON.parse(read.text);
  } catch {
    return { ok: false, res: apiError(400, "Invalid JSON in request body. Ensure all strings are properly escaped.", "invalid_json", {}, headers) };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, res: apiError(400, "Request body must be a JSON object", "invalid_body", {}, headers) };
  }
  if (jsonDepth(body) > MAX_JSON_DEPTH) {
    return { ok: false, res: apiError(400, `Request body is nested more than ${MAX_JSON_DEPTH} levels deep`, "invalid_body", {}, headers) };
  }
  return { ok: true, body: body as Record<string, unknown> };
}

export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
