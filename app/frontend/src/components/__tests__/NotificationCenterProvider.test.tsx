// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  NotificationCenterProvider,
  useNotificationCenter,
} from "@/components/NotificationCenterProvider";

const session = vi.hoisted(() => ({ publicKey: null as string | null, failMarkRead: false }));

vi.mock("@/lib/publicKey", () => ({
  resolveAuthenticatedPublicKey: () => session.publicKey,
}));

vi.mock("@/lib/api", () => ({
  getQuickexApiBase: () => "http://api.test",
}));

const WALLET_A = `G${"A".repeat(55)}`;
const WALLET_B = `G${"B".repeat(55)}`;

const ACCOUNTS: Record<string, {
  pages: Record<string, { data: unknown[]; pagination: { has_more: boolean } }>;
  unreadCount: number;
}> = {
  [WALLET_A]: {
    pages: {
      "1": {
        data: [
          { id: "a1", title: "Title a1", body: "", eventType: "payment", createdAt: "2026-01-03T00:00:00.000Z", read: false },
          { id: "a2", title: "Title a2", body: "", eventType: "payment", createdAt: "2026-01-02T00:00:00.000Z", read: true },
        ],
        pagination: { has_more: true },
      },
      "2": {
        data: [
          { id: "a3", title: "Title a3", body: "", eventType: "system", createdAt: "2026-01-01T00:00:00.000Z", read: false },
        ],
        pagination: { has_more: false },
      },
    },
    unreadCount: 2,
  },
  [WALLET_B]: {
    pages: {
      "1": {
        data: [
          { id: "b1", title: "Title b1", body: "", eventType: "escrow", createdAt: "2026-01-03T00:00:00.000Z", read: false },
        ],
        pagination: { has_more: false },
      },
    },
    unreadCount: 1,
  },
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function bearerOf(init?: RequestInit): string {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return (headers.Authorization ?? "").replace("Bearer ", "");
}

function installFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const account = ACCOUNTS[bearerOf(init)];
    if (!account) return jsonResponse({ message: "unknown wallet" }, 401);

    if (method === "GET" && url.pathname === "/notifications/in-app") {
      const page = url.searchParams.get("page") ?? "1";
      return jsonResponse(account.pages[page] ?? { data: [], pagination: { has_more: false } });
    }
    if (method === "GET" && url.pathname === "/session/bootstrap") {
      return jsonResponse({ unreadCount: account.unreadCount });
    }
    if (method === "POST" && url.pathname.endsWith("/read")) {
      if (session.failMarkRead) return jsonResponse({ message: "boom" }, 500);
      return jsonResponse({ success: true, unreadCount: account.unreadCount - 1 });
    }
    return jsonResponse({ message: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function Probe() {
  const center = useNotificationCenter();
  return (
    <div>
      <span data-testid="count">{center.unreadCount}</span>
      <span data-testid="status">{center.status}</span>
      <span data-testid="more">{center.hasMore ? "more" : "none"}</span>
      <span data-testid="error">{center.actionError ?? ""}</span>
      <ul>
        {center.notifications.map((notification) => (
          <li key={notification.id}>{notification.title}</li>
        ))}
      </ul>
      <button type="button" onClick={() => void center.markAsRead("a1")}>
        mark-a1
      </button>
      <button type="button" onClick={() => void center.loadMore()}>
        load-more
      </button>
    </div>
  );
}

function renderCenter() {
  return render(
    <NotificationCenterProvider>
      <Probe />
    </NotificationCenterProvider>,
  );
}

describe("NotificationCenterProvider", () => {
  beforeEach(() => {
    session.publicKey = WALLET_A;
    session.failMarkRead = false;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads the wallet's notifications and the authoritative unread count", async () => {
    installFetch();
    renderCenter();

    expect(await screen.findByText("Title a1")).toBeInTheDocument();
    expect(screen.getByText("Title a2")).toBeInTheDocument();
    expect(screen.getByTestId("count")).toHaveTextContent("2");
    expect(screen.getByTestId("status")).toHaveTextContent("ready");
  });

  it("drops the previous wallet's notifications when the account switches", async () => {
    installFetch();
    renderCenter();
    expect(await screen.findByText("Title a1")).toBeInTheDocument();

    session.publicKey = WALLET_B;

    expect(await screen.findByText("Title b1", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByText("Title a1")).not.toBeInTheDocument();
    expect(screen.queryByText("Title a2")).not.toBeInTheDocument();
    expect(screen.getByTestId("count")).toHaveTextContent("1");
  });

  it("appends the next page on load more and stops when has_more is false", async () => {
    installFetch();
    renderCenter();
    expect(await screen.findByText("Title a1")).toBeInTheDocument();
    expect(screen.getByTestId("more")).toHaveTextContent("more");

    fireEvent.click(screen.getByRole("button", { name: "load-more" }));

    expect(await screen.findByText("Title a3")).toBeInTheDocument();
    expect(screen.getByTestId("more")).toHaveTextContent("none");
  });

  it("rolls back an optimistic mark-as-read when the request fails", async () => {
    installFetch();
    session.failMarkRead = true;
    renderCenter();
    expect(await screen.findByText("Title a1")).toBeInTheDocument();
    expect(screen.getByTestId("count")).toHaveTextContent("2");

    fireEvent.click(screen.getByRole("button", { name: "mark-a1" }));

    await waitFor(() =>
      expect(screen.getByTestId("error")).toHaveTextContent("The change was reverted."),
    );
    expect(screen.getByTestId("count")).toHaveTextContent("2");
  });
});
