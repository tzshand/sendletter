// The operator. Admin pages and routes are for this account only: everyone else gets
// a redirect or a 404, so the Admin tab does not exist for customers.

import type { Session } from "@/lib/auth";

export const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "colinh.shand@gmail.com").trim().toLowerCase();

export const isAdmin = (session: Pick<Session, "email"> | null): boolean =>
  Boolean(session?.email) && session!.email.trim().toLowerCase() === ADMIN_EMAIL;
