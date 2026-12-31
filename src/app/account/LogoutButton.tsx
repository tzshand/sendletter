"use client";

import { useRouter } from "next/navigation";
import { LogOut } from "lucide-react";

export function LogoutButton() {
  const router = useRouter();
  return (
    <button
      onClick={async () => {
        await fetch("/api/auth/logout", { method: "POST" });
        router.push("/");
      }}
      className="flex items-center gap-1.5 text-sm text-white/60 hover:text-white transition-colors"
    >
      <LogOut size={14} />
      Log out
    </button>
  );
}
