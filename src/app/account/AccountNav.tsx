"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { href: "/account/orders", label: "Orders" },
  { href: "/account/invoices", label: "Invoices" },
  { href: "/account/api", label: "API" },
  { href: "/account/profile", label: "Profile & billing" },
];

export function AccountNav({ admin = false }: { admin?: boolean }) {
  const path = usePathname();
  const tabs = admin ? [...TABS, { href: "/account/admin", label: "Admin" }] : TABS;
  return (
    <nav className="flex gap-1 border-b border-gray-200 mb-8 print:hidden" aria-label="Account">
      {tabs.map((t) => {
        const active = path === t.href || path.startsWith(t.href + "/");
        return (
          <Link
            key={t.href}
            href={t.href}
            className={`px-3 py-2.5 text-sm font-semibold -mb-px border-b-2 transition-colors ${
              active ? "border-brand text-gray-900" : "border-transparent text-gray-500 hover:text-gray-800"
            }`}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
