import { redirect } from "next/navigation";

// The profile now lives inside the account area (one place for orders, invoices, API and profile).
// Old links, bookmarks and the sign-in redirects land here and are sent on, query string and all.
export default async function ProfileRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) qs.append(k, x);
  redirect(`/account/profile${qs.size ? `?${qs}` : ""}`);
}
