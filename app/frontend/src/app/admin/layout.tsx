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
