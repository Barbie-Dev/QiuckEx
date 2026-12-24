/**
 * CSV helpers shared by the dashboard export and the history export.
 *
 * - Cells that start with a spreadsheet formula trigger (`=`, `+`, `-`, `@`,
 *   tab, carriage return) are prefixed with `'` so Excel/Sheets never evaluate
 *   attacker-controlled memos or addresses as formulas.
 * - Large exports are assembled in chunks and yield to the event loop between
 *   chunks so the main thread stays responsive. Callers can cancel via an
 *   AbortSignal and receive progress callbacks.
 */

const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

export type CsvCellValue = string | number | null | undefined;

export function escapeCsvCell(value: CsvCellValue): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (FORMULA_TRIGGER.test(text)) {
    text = `'${text}`;
  }
  return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvLine(cells: readonly CsvCellValue[]): string {
  return cells.map(escapeCsvCell).join(",");
}

export class CsvExportCancelledError extends Error {
  constructor() {
    super("CSV export cancelled");
    this.name = "CsvExportCancelledError";
  }
}

export interface CsvStreamOptions {
  /** Rows assembled per chunk before yielding to the event loop. */
  chunkSize?: number;
  signal?: AbortSignal;
  onProgress?: (processed: number, total: number) => void;
}

const yieldToMain = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Builds a CSV Blob from `items` in chunks. Rejects with
 * CsvExportCancelledError if the signal aborts before completion.
 */
export async function buildCsvBlob<T>(
  items: readonly T[],
  headers: readonly string[],
  toCells: (item: T) => readonly CsvCellValue[],
  options: CsvStreamOptions = {},
): Promise<Blob> {
  const chunkSize = Math.max(1, options.chunkSize ?? 500);
  const parts: string[] = [`${csvLine(headers)}\n`];

  for (let start = 0; start < items.length; start += chunkSize) {
    if (options.signal?.aborted) throw new CsvExportCancelledError();

    const end = Math.min(start + chunkSize, items.length);
    let chunk = "";
    for (let i = start; i < end; i += 1) {
      chunk += `${csvLine(toCells(items[i] as T))}\n`;
    }
    parts.push(chunk);
    options.onProgress?.(end, items.length);

    await yieldToMain();
  }

  if (options.signal?.aborted) throw new CsvExportCancelledError();

  return new Blob(parts, { type: "text/csv;charset=utf-8;" });
}

/** Triggers a browser download for a Blob and releases its object URL. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
