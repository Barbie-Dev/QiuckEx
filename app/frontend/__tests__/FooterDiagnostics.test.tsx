// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FooterDiagnostics } from "@/components/FooterDiagnostics";

const originalEnv = process.env;

function setEnv(overrides: Record<string, string | undefined>) {
  process.env = { ...originalEnv, ...overrides };
}

beforeEach(() => {
  setEnv({
    NEXT_PUBLIC_STELLAR_NETWORK: "testnet",
    NEXT_PUBLIC_VERCEL_ENV: "preview",
    NEXT_PUBLIC_QUICKEX_API_URL: "https://api-staging.quickex.to/?token=secret",
  });
});

afterEach(() => {
  process.env = originalEnv;
});

describe("FooterDiagnostics", () => {
  it("opens the diagnostics dialog from the footer toggle", () => {
    render(<FooterDiagnostics />);

    fireEvent.click(
      screen.getByRole("button", { name: /deployment diagnostics/i }),
    );

    expect(
      screen.getByRole("dialog", { name: /deployment diagnostics/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: /preview deployment diagnostics/i }),
    ).toBeInTheDocument();
  });

  it("opens with the keyboard shortcut and closes with Escape", () => {
    render(<FooterDiagnostics />);

    fireEvent.keyDown(window, {
      key: "D",
      code: "KeyD",
      altKey: true,
      shiftKey: true,
    });

    expect(
      screen.getByRole("dialog", { name: /deployment diagnostics/i }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(
      screen.queryByRole("dialog", { name: /deployment diagnostics/i }),
    ).not.toBeInTheDocument();
  });

  it("never shows the toggle or dialog on mainnet production", () => {
    setEnv({
      NEXT_PUBLIC_STELLAR_NETWORK: "mainnet",
      NEXT_PUBLIC_VERCEL_ENV: "production",
    });

    render(<FooterDiagnostics />);
    fireEvent.keyDown(window, {
      key: "d",
      code: "KeyD",
      altKey: true,
      shiftKey: true,
    });

    expect(
      screen.queryByRole("button", { name: /deployment diagnostics/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: /deployment diagnostics/i }),
    ).not.toBeInTheDocument();
  });

  it("strips query strings and credentials from displayed URLs", () => {
    setEnv({
      NEXT_PUBLIC_STELLAR_NETWORK: "testnet",
      NEXT_PUBLIC_VERCEL_ENV: "preview",
      NEXT_PUBLIC_QUICKEX_API_URL: "https://user:pass@api-staging.quickex.to/?token=secret",
    });

    render(<FooterDiagnostics />);
    fireEvent.click(
      screen.getByRole("button", { name: /deployment diagnostics/i }),
    );

    expect(screen.getByText("https://api-staging.quickex.to")).toBeInTheDocument();
    expect(screen.queryByText(/secret/)).not.toBeInTheDocument();
    expect(screen.queryByText(/user:pass/)).not.toBeInTheDocument();
  });
});
