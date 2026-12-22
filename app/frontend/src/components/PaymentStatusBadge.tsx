export type PaymentStatus = "pending" | "paid" | "expired" | "refunded";

const STATUS_LABELS: Record<PaymentStatus, string> = {
  pending: "Pending",
  paid: "Paid",
  expired: "Expired",
  refunded: "Refunded",
};

const STATUS_CLASSES: Record<PaymentStatus, string> = {
  pending: "border-amber-300/40 bg-amber-400/10 text-amber-600 dark:text-amber-300",
  paid: "border-emerald-300/40 bg-emerald-400/10 text-emerald-600 dark:text-emerald-300",
  expired: "border-border bg-surface text-muted",
  refunded: "border-indigo-300/40 bg-indigo-500/10 text-brand",
};

export function PaymentStatusBadge({ status }: { status: PaymentStatus }) {
  return (
    <span
      data-testid="payment-status-badge"
      data-status={status}
      className={`inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.24em] ${STATUS_CLASSES[status]}`}
    >
      {STATUS_LABELS[status]}
    </span>
  );
}

/** Maps an activity-feed status ("Settled" | "Pending") to a badge status. */
export function toPaymentStatus(feedStatus: "Settled" | "Pending"): PaymentStatus {
  return feedStatus === "Settled" ? "paid" : "pending";
}
