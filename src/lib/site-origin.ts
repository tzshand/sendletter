// The address the visitor actually used. Behind the proxy, a route handler's req.url carries the server's own bind address
// (https://0.0.0.0:3100), which Google refuses as a redirect URI and a browser cannot follow.
export function siteOrigin(req: Request): string {
  const url = new URL(req.url);
  const first = (v: string | null) => v?.split(",")[0]?.trim() || null;
  const host = first(req.headers.get("x-forwarded-host")) ?? first(req.headers.get("host")) ?? url.host;
  const proto = first(req.headers.get("x-forwarded-proto")) ?? url.protocol.replace(":", "");
  return `${proto}://${host}`;
}
