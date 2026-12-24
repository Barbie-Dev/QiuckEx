// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DeliveryInspectorSections, type DeliveryInspectorSectionsProps } from "./DeliveryInspectorSections";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

const baseProps = (
  overrides: Partial<DeliveryInspectorSectionsProps> = {},
): DeliveryInspectorSectionsProps => ({
  delivery: {
    eventId: "evt_123",
    eventType: "payment.received",
    status: "sent",
    createdAt: "2026-06-01T11:59:00.000Z",
  },
  detail: null,
  apiVersion: "v1",
  previousSecretExpiresAt: null,
  now: NOW,
  feedback: null,
  redeliverBusy: false,
  onRedeliver: vi.fn(),
  ...overrides,
});

describe("DeliveryInspectorSections", () => {
  it("shows the exact INV-16 reason and that redelivery is unlocked for a quarantined delivery", () => {
    render(
      <DeliveryInspectorSections
        {...baseProps({
          delivery: {
            eventId: "evt_123",
            eventType: "payment.received",
            status: "dlq",
            createdAt: "2026-06-01T11:59:00.000Z",
          },
          detail: { dlqReason: "PERMANENT_CLIENT_ERROR" },
        })}
      />,
    );

    expect(screen.getByText("Quarantined · INV-16")).toBeInTheDocument();
    expect(screen.getByTestId("quarantine-reason")).toHaveTextContent(
      "Reason: PERMANENT_CLIENT_ERROR",
    );
    expect(screen.getByTestId("redeliver-status")).toHaveTextContent("Unlocked");
    expect(screen.getByRole("button", { name: "Redeliver now" })).toBeEnabled();
  });

  it("shows the previous secret expiry and countdown without ever showing the secret", () => {
    render(
      <DeliveryInspectorSections
        {...baseProps({
          previousSecretExpiresAt: new Date(NOW + 5 * 60_000).toISOString(),
        })}
      />,
    );

    const countdown = screen.getByTestId("rotation-countdown");
    expect(countdown).toHaveTextContent("Previous secret accepted until");
    expect(countdown).toHaveTextContent("5m 00s left");
    expect(screen.getByText("The previous secret is never displayed.")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/whsec_/);
  });

  it("shows no rotation message when no overlap window is active", () => {
    render(<DeliveryInspectorSections {...baseProps()} />);
    expect(screen.getByText("No rotation overlap window is active.")).toBeInTheDocument();
  });

  it("locks redelivery and shows a countdown during the replay cooldown", () => {
    render(
      <DeliveryInspectorSections
        {...baseProps({
          delivery: {
            eventId: "evt_123",
            eventType: "payment.received",
            status: "dlq",
            createdAt: "2026-06-01T11:59:00.000Z",
          },
          detail: { dlqReason: "ATTEMPTS_EXHAUSTED", lastReplayAt: new Date(NOW - 10_000).toISOString() },
        })}
      />,
    );

    expect(screen.getByRole("button", { name: "Redeliver now" })).toBeDisabled();
    expect(screen.getByTestId("cooldown-countdown")).toHaveTextContent("Cooldown: 20s remaining");
    expect(screen.getByTestId("redeliver-status")).toHaveTextContent("Locked");
  });

  it("shows already-delivered feedback as a status message", () => {
    render(
      <DeliveryInspectorSections
        {...baseProps({
          feedback: {
            kind: "already-delivered",
            message: "This event was already delivered successfully. No redelivery was sent.",
          },
        })}
      />,
    );
    expect(screen.getByTestId("redelivery-feedback")).toHaveTextContent("already delivered");
  });

  it("calls onRedeliver when the button is pressed on an unlocked quarantined delivery", () => {
    const onRedeliver = vi.fn();
    render(
      <DeliveryInspectorSections
        {...baseProps({
          onRedeliver,
          delivery: {
            eventId: "evt_123",
            eventType: "payment.received",
            status: "dlq",
            createdAt: "2026-06-01T11:59:00.000Z",
          },
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Redeliver now" }));
    expect(onRedeliver).toHaveBeenCalledTimes(1);
  });

  it("renders the pinned API version and a snippet without the raw secret", () => {
    render(<DeliveryInspectorSections {...baseProps({ apiVersion: "v2" })} />);
    expect(screen.getByTestId("api-version")).toHaveTextContent("v2");
    expect(screen.getByTestId("verification-snippet").textContent).toContain("v2");
    expect(screen.getByTestId("verification-snippet").textContent).toContain("QUICKEX_WEBHOOK_SECRET");
  });
});
