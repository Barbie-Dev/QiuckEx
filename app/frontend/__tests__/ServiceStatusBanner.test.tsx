// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceStatusBanner } from "@/components/ServiceStatusBanner";
import type { ServiceHealthSummary } from "@/hooks/useServiceHealth";

const healthMock = vi.hoisted(() => ({
  useServiceHealth: vi.fn(),
}));

vi.mock("@/hooks/useServiceHealth", () => healthMock);

const healthySummary: ServiceHealthSummary = {
  backend: "healthy",
  overall: "healthy",
  horizon: "healthy",
  sorobanRpc: "healthy",
  supabase: "healthy",
  indexer: "healthy",
  dataFreshness: "fresh",
  checkedAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(() => {
  window.sessionStorage.clear();
  healthMock.useServiceHealth.mockReset();
});

describe("ServiceStatusBanner", () => {
  it("renders nothing while all services are healthy", () => {
    healthMock.useServiceHealth.mockReturnValue({
      summary: healthySummary,
      loading: false,
      refresh: vi.fn(),
    });

    const { container } = render(<ServiceStatusBanner />);
    expect(container.firstChild).toBeNull();
  });

  it("shows Horizon degradation with read-only availability before signing", () => {
    healthMock.useServiceHealth.mockReturnValue({
      summary: {
        ...healthySummary,
        overall: "degraded",
        horizon: "degraded",
      },
      loading: false,
      refresh: vi.fn(),
    });

    render(<ServiceStatusBanner />);

    const banner = screen.getByTestId("service-status-banner");
    expect(banner).toHaveAttribute("role", "status");
    expect(banner).toHaveTextContent(/Horizon submission is degraded/i);
    expect(banner).toHaveTextContent(/Read-only access: available/i);
    expect(banner).toHaveTextContent(/Writes: degraded/i);
  });

  it("shows a write outage for unhealthy Soroban RPC and stays honest about reads", () => {
    healthMock.useServiceHealth.mockReturnValue({
      summary: {
        ...healthySummary,
        overall: "unhealthy",
        sorobanRpc: "unhealthy",
      },
      loading: false,
      refresh: vi.fn(),
    });

    render(<ServiceStatusBanner />);

    const banner = screen.getByTestId("service-status-banner");
    expect(banner).toHaveAttribute("data-severity", "outage");
    expect(banner).toHaveTextContent(/Soroban writes are unavailable/i);
    expect(banner).toHaveTextContent(/Read-only access: available/i);
    expect(banner).toHaveTextContent(/Writes: unavailable/i);
    expect(banner).toHaveTextContent(/Do not sign a new transaction/i);
  });

  it("is dismissible and remembers the dismissal for the same health state", () => {
    healthMock.useServiceHealth.mockReturnValue({
      summary: { ...healthySummary, overall: "degraded", indexer: "degraded" },
      loading: false,
      refresh: vi.fn(),
    });

    const { rerender } = render(<ServiceStatusBanner />);
    fireEvent.click(
      screen.getByRole("button", { name: /dismiss service status notice/i }),
    );
    expect(screen.queryByTestId("service-status-banner")).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem("quickex:service-status-dismissed")).toBeTruthy();

    rerender(<ServiceStatusBanner />);
    expect(screen.queryByTestId("service-status-banner")).not.toBeInTheDocument();
  });

  it("shows the banner again when degraded services change", () => {
    healthMock.useServiceHealth.mockReturnValue({
      summary: { ...healthySummary, overall: "degraded", indexer: "degraded" },
      loading: false,
      refresh: vi.fn(),
    });

    const { rerender } = render(<ServiceStatusBanner />);
    fireEvent.click(
      screen.getByRole("button", { name: /dismiss service status notice/i }),
    );

    healthMock.useServiceHealth.mockReturnValue({
      summary: { ...healthySummary, overall: "degraded", horizon: "degraded" },
      loading: false,
      refresh: vi.fn(),
    });
    rerender(<ServiceStatusBanner />);

    expect(screen.getByTestId("service-status-banner")).toBeInTheDocument();
  });

  it("uses reduced-motion-safe styling on its controls", () => {
    healthMock.useServiceHealth.mockReturnValue({
      summary: { ...healthySummary, overall: "degraded", horizon: "degraded" },
      loading: false,
      refresh: vi.fn(),
    });

    render(<ServiceStatusBanner />);

    const dismiss = screen.getByRole("button", {
      name: /dismiss service status notice/i,
    });
    expect(dismiss.className).toContain("motion-reduce:transition-none");
    expect(screen.getByTestId("service-status-banner").className).not.toMatch(
      /animate-/,
    );
  });
});
