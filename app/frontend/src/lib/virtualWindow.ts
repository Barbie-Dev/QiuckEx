export interface VirtualWindowInput {
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  rowCount: number;
  /** Extra rows rendered above and below the viewport to hide pop-in while scrolling. */
  overscan?: number;
}

export interface VirtualWindow {
  /** Index of the first rendered row (inclusive). */
  start: number;
  /** Index after the last rendered row (exclusive). */
  end: number;
}

/** Computes which fixed-height rows fall inside the viewport plus overscan. */
export function getVirtualWindow({
  scrollTop,
  viewportHeight,
  rowHeight,
  rowCount,
  overscan = 5,
}: VirtualWindowInput): VirtualWindow {
  if (rowCount <= 0 || rowHeight <= 0) return { start: 0, end: 0 };

  const firstVisible = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visibleCount = Math.ceil(Math.max(0, viewportHeight) / rowHeight);

  const start = Math.max(0, Math.min(firstVisible, rowCount) - overscan);
  const end = Math.min(rowCount, firstVisible + visibleCount + overscan);

  return { start, end: Math.max(start, end) };
}
