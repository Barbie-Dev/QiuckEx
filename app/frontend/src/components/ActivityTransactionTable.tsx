"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import type { ActivityFeedItem } from "@/hooks/activityFeedApi";
import { PaymentStatusBadge, toPaymentStatus } from "@/components/PaymentStatusBadge";
import {
  buildCsvBlob,
  CsvExportCancelledError,
  downloadBlob,
  type CsvCellValue,
} from "@/lib/csvExport";
import { getVirtualWindow } from "@/lib/virtualWindow";

/** Fixed row height keeps windowing arithmetic exact. Cell content is sized to fit. */
const ROW_HEIGHT = 104;
/** Approximate rendered height of the sticky header row. */
const HEADER_HEIGHT = 56;
const VIEWPORT_HEIGHT = 640;
const OVERSCAN_ROWS = 6;
const COLUMN_COUNT = 5;
const CSV_CHUNK_SIZE = 500;

const CSV_HEADERS = [
  "Date",
  "Amount",
  "Asset",
  "Status",
  "From",
  "To",
  "Memo",
  "TX Hash",
];

const FOCUS_RING_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 focus-visible:ring-offset-2 focus-visible:ring-offset-background";

function toAnchorId(prefix: string, value: string) {
  return `${prefix}-${value.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

function shortAddress(key: string): string {
  if (key.length <= 12) return key;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function toCsvCells(item: ActivityFeedItem): CsvCellValue[] {
  return [
    item.timestamp || item.date,
    item.amount,
    item.asset,
    item.status,
    item.source,
    item.destination,
    item.memo,
    item.id,
  ];
}

/** Scroll offset that makes the row at `index` fully visible below the sticky header. */
function scrollOffsetForRow(index: number, container: HTMLElement): number {
  const rowTop = index * ROW_HEIGHT;
  if (rowTop < container.scrollTop) return rowTop;
  const bottomNeeded = HEADER_HEIGHT + rowTop + ROW_HEIGHT - container.clientHeight;
  if (bottomNeeded > container.scrollTop) return bottomNeeded;
  return container.scrollTop;
}

export interface ActivityTransactionTableProps {
  items: ActivityFeedItem[];
  highlightedTransaction?: string | null;
}

export function ActivityTransactionTable({
  items,
  highlightedTransaction = null,
}: ActivityTransactionTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(VIEWPORT_HEIGHT);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [focusRequest, setFocusRequest] = useState<{ index: number } | null>(null);

  const [exportProgress, setExportProgress] = useState<{
    processed: number;
    total: number;
  } | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  const rowCount = items.length;
  const safeFocusedIndex = Math.min(focusedIndex, Math.max(0, rowCount - 1));

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const measure = () => {
      setViewportHeight(container.clientHeight || VIEWPORT_HEIGHT);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  // Scroll a highlighted (notification-linked) transaction into the virtual window.
  useEffect(() => {
    if (!highlightedTransaction) return;
    const index = items.findIndex((item) => item.id === highlightedTransaction);
    const container = scrollRef.current;
    if (index < 0 || !container) return;
    const next = scrollOffsetForRow(index, container);
    container.scrollTop = next;
    setScrollTop(container.scrollTop);
    setFocusedIndex(index);
    // Only react to the highlight target, not to every item refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightedTransaction]);

  // Move DOM focus to the row requested by keyboard navigation once it is mounted.
  useEffect(() => {
    if (!focusRequest) return;
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-row-index="${focusRequest.index}"]`)
      ?.focus({ preventScroll: true });
  }, [focusRequest]);

  useEffect(() => {
    return () => exportAbortRef.current?.abort();
  }, []);

  const { start, end } = getVirtualWindow({
    scrollTop,
    viewportHeight,
    rowHeight: ROW_HEIGHT,
    rowCount,
    overscan: OVERSCAN_ROWS,
  });

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (rowCount === 0) return;
    const container = scrollRef.current;
    const pageSize = Math.max(1, Math.floor(viewportHeight / ROW_HEIGHT) - 1);
    let next: number;

    switch (event.key) {
      case "ArrowDown":
        next = Math.min(rowCount - 1, safeFocusedIndex + 1);
        break;
      case "ArrowUp":
        next = Math.max(0, safeFocusedIndex - 1);
        break;
      case "PageDown":
        next = Math.min(rowCount - 1, safeFocusedIndex + pageSize);
        break;
      case "PageUp":
        next = Math.max(0, safeFocusedIndex - pageSize);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = rowCount - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    setFocusedIndex(next);
    if (container) {
      container.scrollTop = scrollOffsetForRow(next, container);
      setScrollTop(container.scrollTop);
    }
    setFocusRequest({ index: next });
  };

  const handleExport = async () => {
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportError(null);
    setExportProgress({ processed: 0, total: rowCount });

    try {
      const blob = await buildCsvBlob(items, CSV_HEADERS, toCsvCells, {
        chunkSize: CSV_CHUNK_SIZE,
        signal: controller.signal,
        onProgress: (processed, total) => setExportProgress({ processed, total }),
      });
      downloadBlob(blob, `quickex-transactions-${Date.now()}.csv`);
    } catch (error) {
      if (!(error instanceof CsvExportCancelledError)) {
        setExportError("Export failed. Please try again.");
      }
    } finally {
      exportAbortRef.current = null;
      setExportProgress(null);
    }
  };

  const cancelExport = () => exportAbortRef.current?.abort();

  const percent =
    exportProgress && exportProgress.total > 0
      ? Math.round((exportProgress.processed / exportProgress.total) * 100)
      : 100;

  const visibleItems = items.slice(start, end);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-6 py-4 sm:px-10">
        <p className="text-sm text-muted" aria-live="polite">
          {rowCount.toLocaleString()} payment{rowCount === 1 ? "" : "s"}. Use the
          arrow keys to move between rows.
        </p>
        <div className="flex items-center gap-2">
          {exportProgress ? (
            <>
              <span className="text-sm text-muted" role="status">
                Exporting… {percent}%
              </span>
              <button
                type="button"
                onClick={cancelExport}
                className={`rounded-xl border border-border bg-surface px-4 py-2 text-sm font-semibold text-muted transition hover:text-foreground ${FOCUS_RING_CLASS}`}
              >
                Cancel export
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void handleExport()}
              disabled={rowCount === 0}
              className={`rounded-xl border border-border bg-surface px-4 py-2 text-sm font-semibold text-muted transition hover:border-indigo-300/40 hover:text-foreground disabled:opacity-50 ${FOCUS_RING_CLASS}`}
            >
              Export CSV
            </button>
          )}
        </div>
        {exportError ? (
          <p role="alert" className="w-full text-sm text-danger">
            {exportError}
          </p>
        ) : null}
      </div>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
        className="max-h-[640px] overflow-auto"
      >
        <table
          aria-rowcount={rowCount + 1}
          className="min-w-[700px] w-full text-left"
        >
          <caption className="sr-only">
            Recent payment activity from the Stellar network.
          </caption>
          <thead className="sticky top-0 z-10 bg-card">
            <tr
              aria-rowindex={1}
              className="border-b border-border text-[10px] font-semibold uppercase tracking-[0.24em] text-muted"
            >
              <th scope="col" className="px-6 py-4 sm:px-10 sm:py-6">
                Transaction
              </th>
              <th scope="col" className="px-6 py-4 sm:px-10 sm:py-6">
                Amount
              </th>
              <th scope="col" className="px-6 py-4 sm:px-10 sm:py-6">
                Memo / Status
              </th>
              <th scope="col" className="px-6 py-4 sm:px-10 sm:py-6">
                From / To
              </th>
              <th scope="col" className="px-6 py-4 sm:px-10 sm:py-6">
                Date
              </th>
            </tr>
          </thead>

          <tbody>
            {start > 0 ? (
              <tr aria-hidden="true">
                <td colSpan={COLUMN_COUNT} style={{ height: start * ROW_HEIGHT, padding: 0 }} />
              </tr>
            ) : null}

            {visibleItems.map((item, offset) => {
              const index = start + offset;
              const isHighlighted = item.id === highlightedTransaction;

              return (
                <tr
                  key={item.id}
                  id={toAnchorId("transaction", item.id)}
                  data-row-index={index}
                  aria-rowindex={index + 2}
                  tabIndex={index === safeFocusedIndex ? 0 : -1}
                  onFocus={() => setFocusedIndex(index)}
                  style={{ height: ROW_HEIGHT }}
                  className={`border-b border-border transition ${
                    isHighlighted ? "bg-indigo-500/10" : "hover:bg-surface"
                  } ${FOCUS_RING_CLASS}`}
                >
                  <td className="px-6 align-middle sm:px-10">
                    <div className="flex items-center gap-3">
                      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-surface font-mono text-[10px] opacity-70">
                        #{index + 1}
                      </span>
                      <span className="font-mono text-sm text-foreground sm:text-base">
                        {shortAddress(item.id)}
                      </span>
                    </div>
                  </td>
                  <td className="px-6 align-middle text-lg font-semibold sm:px-10">
                    {item.amount} {item.asset}
                  </td>
                  <td className="px-6 align-middle sm:px-10">
                    <div className="flex flex-col gap-1.5">
                      {item.memo ? (
                        <span className="font-semibold text-foreground">{item.memo}</span>
                      ) : (
                        <span className="text-xs italic text-subtle">No memo</span>
                      )}
                      <PaymentStatusBadge status={toPaymentStatus(item.status)} />
                    </div>
                  </td>
                  <td className="px-6 align-middle sm:px-10">
                    <div className="flex flex-col gap-1">
                      <span className="text-xs text-muted">
                        From:{" "}
                        <span className="font-mono text-subtle">{shortAddress(item.source)}</span>
                      </span>
                      <span className="text-xs text-muted">
                        To:{" "}
                        <span className="font-mono text-subtle">
                          {shortAddress(item.destination)}
                        </span>
                      </span>
                    </div>
                  </td>
                  <td className="px-6 align-middle text-muted sm:px-10">{item.date}</td>
                </tr>
              );
            })}

            {end < rowCount ? (
              <tr aria-hidden="true">
                <td
                  colSpan={COLUMN_COUNT}
                  style={{ height: (rowCount - end) * ROW_HEIGHT, padding: 0 }}
                />
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </>
  );
}
