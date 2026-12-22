"use client";

import { useState, type ReactNode } from "react";
import {
  buildReceiptExport,
  explorerTxUrl,
  receiptAssetBadge,
  receiptExportFilename,
  receiptFeeBreakdown,
  receiptStatusBadge,
  type ReceiptRecord,
} from "@/lib/receipts";

const STATUS_TONE_CLASS: Record<"success" | "pending" | "failed", string> = {
  success: "border-emerald-400/50 bg-emerald-500/10 text-emerald-300",
  pending: "border-amber-400/50 bg-amber-500/10 text-amber-300",
  failed: "border-red-400/50 bg-red-500/10 text-red-300",
};

const formatDateTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "UTC",
  }).format(date) + " UTC";
};

function CopyValue({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard can be blocked; the value stays visible to copy by hand.
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-semibold uppercase tracking-wider text-muted">{label}</span>
      <div className="flex items-start gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg bg-background/60 px-2 py-1 text-xs">
          {value}
        </code>
        <button
          type="button"
          onClick={copy}
          className="print:hidden shrink-0 rounded-lg border border-border-strong px-2 py-1 text-xs font-semibold"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4">
      <dt className="text-xs font-semibold uppercase tracking-wider text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </div>
  );
}

export function ReceiptView({ receipt }: { receipt: ReceiptRecord }) {
  const status = receiptStatusBadge(receipt.status);
  const asset = receiptAssetBadge(receipt.asset);
  const fees = receiptFeeBreakdown(receipt.fee);
  const explorer = explorerTxUrl(receipt.txHash, receipt.network);
  const [exportError, setExportError] = useState<string | null>(null);

  const downloadJson = async () => {
    setExportError(null);
    try {
      const payload = await buildReceiptExport(receipt);
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = receiptExportFilename(receipt.txHash);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      setExportError("Export is not available in this browser.");
    }
  };

  return (
    <main className="mx-auto max-w-3xl space-y-6 p-6 print:max-w-none print:p-0 print:text-black">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black">Payment receipt</h1>
          <p className="text-xs text-muted">
            {receipt.network === "mainnet" ? "Mainnet" : "Testnet"} · Receipt {receipt.receiptId}
          </p>
        </div>
        <span
          role="status"
          className={`rounded-full border px-3 py-1 text-xs font-bold ${STATUS_TONE_CLASS[status.tone]}`}
        >
          {status.label}
        </span>
      </header>

      <section className="rounded-2xl border border-border-strong bg-card p-6">
        <p className="text-3xl font-black" data-testid="receipt-amount">
          {receipt.displayAmount}
        </p>
        {receipt.memo && (
          <p className="mt-2 text-sm text-muted">
            Memo: <span className="break-words">{receipt.memo}</span>
          </p>
        )}
      </section>

      <section className="rounded-2xl border border-border-strong bg-card p-6">
        <dl className="divide-y divide-border-strong">
          <Row label="Transaction">
            <div className="space-y-2">
              <CopyValue label="Hash" value={receipt.txHash} />
              {explorer && (
                <a
                  href={explorer}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="print:hidden text-xs font-semibold text-brand underline"
                >
                  View on Stellar Expert
                </a>
              )}
            </div>
          </Row>
          <Row label="Asset">
            <span className="font-semibold">{asset.label}</span>
            {asset.issuer && (
              <div className="mt-2">
                <CopyValue label="Issuer" value={asset.issuer} />
              </div>
            )}
          </Row>
          <Row label="Fees">
            <ul className="space-y-1 font-mono text-xs">
              <li>Network fee: {fees.networkFeeStroops} stroops</li>
              <li>Additional (resource) fee: {fees.additionalFeeStroops} stroops</li>
              <li>Total: {fees.totalFeeXlm} XLM</li>
            </ul>
          </Row>
          <Row label="Ledger">
            {receipt.ledger !== null ? `#${receipt.ledger}` : "Not yet closed"}
          </Row>
          <Row label="Time">{formatDateTime(receipt.createdAt)}</Row>
          <Row label="Sender">
            <span className="font-mono text-xs">{receipt.sender.address}</span>
            {receipt.sender.username && <span className="ml-2">@{receipt.sender.username}</span>}
          </Row>
          {receipt.receiver && (
            <Row label="Recipient">
              <span className="font-mono text-xs">{receipt.receiver.address}</span>
              {receipt.receiver.username && (
                <span className="ml-2">@{receipt.receiver.username}</span>
              )}
            </Row>
          )}
          <Row label="Receipt hash">
            <span className="font-mono text-xs break-all">{receipt.receiptHash}</span>
          </Row>
        </dl>
      </section>

      <div className="print:hidden flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => window.print()}
          className="rounded-xl border border-border-strong px-4 py-2 text-sm font-semibold"
        >
          Print / Save as PDF
        </button>
        <button
          type="button"
          onClick={downloadJson}
          className="rounded-xl border border-border-strong px-4 py-2 text-sm font-semibold"
        >
          Download JSON
        </button>
      </div>
      {exportError && (
        <p role="alert" className="print:hidden text-sm text-red-400">
          {exportError}
        </p>
      )}
    </main>
  );
}
