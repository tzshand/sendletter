// An in-memory stand-in for the Canner files store (the storage API that
// lib/draft-store.ts talks to). install() swaps fetch for it.
export const store = new Map<string, Buffer>();
export const clear = () => store.clear();
/** The newest stored file whose key ends with this (e.g. "/print.pdf"), or undefined. */
export const find = (suffix: string): Buffer | undefined => [...store].reverse().find(([k]) => k.endsWith(suffix))?.[1];

let realFetch: typeof fetch | null = null;
/** Makes fetch serve the store. strict: any other network call throws (what setup() in the route tests wants). */
export function install(strict = false) {
  realFetch ??= globalThis.fetch;
  const real = realFetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.pathname.startsWith("/storage/objects")) {
      if (strict) throw new Error("unexpected network call");
      return real(input as never, init);
    }
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") {
      const file = (init.body as FormData).get("file") as Blob;
      store.set(url.searchParams.get("key")!, Buffer.from(await file.arrayBuffer()));
      return json({ ok: true });
    }
    if (url.pathname.endsWith("/download")) {
      const b = store.get(url.searchParams.get("key")!);
      return b ? new Response(new Uint8Array(b)) : new Response("", { status: 404 });
    }
    const prefix = url.searchParams.get("prefix")!;
    return json({ objects: [...store].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.length })) });
  }) as typeof fetch;
}
export function uninstall() {
  if (realFetch) globalThis.fetch = realFetch;
  realFetch = null;
}
