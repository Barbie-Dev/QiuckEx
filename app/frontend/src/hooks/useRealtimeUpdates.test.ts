// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useRealtimeUpdates } from "@/hooks/useRealtimeUpdates";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener() {}

  close() {
    this.closed = true;
  }
}

describe("useRealtimeUpdates", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("is idle and opens no stream until a listing is subscribed", () => {
    const { result } = renderHook(() => useRealtimeUpdates());

    expect(result.current.connectionState).toBe("idle");
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("opens an EventSource for subscribed listings and reports live on open", () => {
    const { result } = renderHook(() => useRealtimeUpdates());

    act(() => result.current.subscribeToListing("listing-1"));

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toContain("listingIds=listing-1");

    act(() => FakeEventSource.instances[0].onopen?.());

    expect(result.current.connectionState).toBe("live");
    expect(result.current.isConnected).toBe(true);
  });

  it("shows reconnecting after a drop and retries with backoff", () => {
    const { result } = renderHook(() => useRealtimeUpdates());
    act(() => result.current.subscribeToListing("listing-1"));
    act(() => FakeEventSource.instances[0].onopen?.());

    act(() => FakeEventSource.instances[0].onerror?.());

    expect(FakeEventSource.instances[0].closed).toBe(true);
    expect(result.current.connectionState).toBe("reconnecting");
    expect(result.current.isConnected).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("closes the stream on unmount", () => {
    const { result, unmount } = renderHook(() => useRealtimeUpdates());
    act(() => result.current.subscribeToListing("listing-1"));

    unmount();

    expect(FakeEventSource.instances[0].closed).toBe(true);
  });
});
