import type { Metadata } from "next";
import { getQuickexApiBase } from "@/lib/api";
import {
  fetchReceiptByTxHash,
  isValidTxHash,
  RECEIPT_ERROR_COPY,
  type ReceiptFetchResult,
} from "@/lib/receipts";
import { ReceiptView } from "./ReceiptView";

interface ReceiptPageProps {
  params: Promise<{ id: string }>;
}

const loadReceipt = async (id: string): Promise<ReceiptFetchResult> =>
  fetchReceiptByTxHash(getQuickexApiBase(), id, fetch, {
    cache: "no-store",
  });

export async function generateMetadata({ params }: ReceiptPageProps): Promise<Metadata> {
  const { id } = await params;
  const result = isValidTxHash(id) ? await loadReceipt(id) : null;

  // Metadata never includes amounts or parties for receipts that are not public.
  if (!result || !result.ok) {
    const copy = result ? RECEIPT_ERROR_COPY[result.reason] : RECEIPT_ERROR_COPY.not_found;
    return { title: `${copy.title} · QuickEx`, robots: { index: false, follow: false } };
  }

  const { receipt } = result;
  return {
    title: `Receipt ${receipt.displayAmount} · QuickEx`,
    description: `Verifiable QuickEx receipt (${receipt.status}).`,
    robots: { index: false, follow: false },
  };
}

export default async function ReceiptPage({ params }: ReceiptPageProps) {
  const { id } = await params;

  const result: ReceiptFetchResult = isValidTxHash(id)
    ? await loadReceipt(id)
    : { ok: false, reason: "not_found" };

  if (!result.ok) {
    const copy = RECEIPT_ERROR_COPY[result.reason];
    return (
      <main className="mx-auto max-w-2xl p-6 print:p-0">
        <section role="alert" className="rounded-2xl border border-border-strong bg-card p-6">
          <h1 className="text-xl font-bold">{copy.title}</h1>
          <p className="mt-2 text-sm text-muted">{copy.body}</p>
        </section>
      </main>
    );
  }

  return <ReceiptView receipt={result.receipt} />;
}
