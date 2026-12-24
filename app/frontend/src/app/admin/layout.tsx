import { ReactNode } from "react";

import { AdminAuthGate } from "@/components/admin/AdminAuthGate";

/**
 * Admin routes render only after the session-scoped admin key is verified by the
 * backend (see AdminAuthGate). There is no client-side bypass: without a verified
 * key, no admin content is rendered.
 */
export default function AdminLayout({ children }: { children: ReactNode }) {
  return <AdminAuthGate>{children}</AdminAuthGate>;
}
import { redirect } from "next/navigation";
import { ReactNode } from "react";
import { checkIsAdmin } from "@/lib/admin-auth";

export default async function AdminLayout({ children }: { children: ReactNode }) {
  if (!(await checkIsAdmin())) {
    redirect("/"); // Admin routes are inaccessible to non-admin users
  }

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="bg-card border-b border-border px-6 py-4 flex items-center justify-between">
        <h1 className="text-xl font-bold text-foreground">Admin Console</h1>
        <div className="text-sm bg-brand-soft text-brand px-3 py-1 rounded-full font-medium">Admin Active</div>
      </header>
      <main className="flex-1 p-6">
        {children}
      </main>
    </div>
  );
}
