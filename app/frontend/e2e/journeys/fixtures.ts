import { test as base, expect, type Page, type Route } from "@playwright/test";

export const API_ORIGIN = "http://127.0.0.1:4001";
export const HORIZON_ORIGIN = "https://horizon-testnet.stellar.org";

/** Deterministic, well-formed testnet public key (G + 55 chars). */
export const MOCK_PUBLIC_KEY = `G${"A".repeat(55)}`;
export const MOCK_OTHER_PUBLIC_KEY = `G${"B".repeat(55)}`;

type MockRoute = {
  /** Path prefix under the API origin, e.g. "/api/payments". */
  path: string;
  method?: string;
  status?: number;
  body: unknown;
};

/**
 * Injects a mock Freighter extension before any app script runs. The app
 * detects Freighter via `"freighter" in window`, so this is enough for
 * connect, account lookup and signing flows.
 */
export async function installMockFreighter(page: Page, publicKey = MOCK_PUBLIC_KEY) {
  await page.addInitScript((key: string) => {
    const freighter = {
      isConnected: async () => ({ isConnected: true }),
      requestAccess: async () => ({ address: key }),
      getPublicKey: async () => ({ address: key }),
      getNetwork: async () => ({
        network: "TESTNET",
        networkPassphrase: "Test SDF Network ; September 2015",
      }),
      signTransaction: async (xdr: string) => ({ signedTxXdr: xdr, signerAddress: key }),
    };
    Object.defineProperty(window, "freighter", { value: freighter, configurable: true });
  }, publicKey);
}

/** Serves JSON for the given API routes; anything else on the API origin gets 404. */
export async function mockApi(page: Page, routes: MockRoute[]) {
  await page.route(`${API_ORIGIN}/**`, async (route: Route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const match = routes.find(
      (r) =>
        url.pathname.startsWith(r.path) && (r.method ?? method) === method,
    );
    if (!match) {
      await route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not mocked"}' });
      return;
    }
    await route.fulfill({
      status: match.status ?? 200,
      contentType: "application/json",
      body: JSON.stringify(match.body),
    });
  });
}

/** Stubs Horizon so account and transaction lookups never hit the network. */
export async function mockHorizon(page: Page, accountBody: unknown = null) {
  await page.route(`${HORIZON_ORIGIN}/**`, async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/accounts/") && accountBody) {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(accountBody) });
      return;
    }
    await route.fulfill({ status: 404, contentType: "application/json", body: '{"status":404}' });
  });
}

/**
 * Collects React hydration errors and uncaught page errors. Journeys assert the
 * list is empty so hydration regressions fail the run instead of passing silently.
 */
export function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (/hydrat|Uncaught|Minified React error/i.test(text)) {
      errors.push(`console: ${text}`);
    }
  });
  return errors;
}

export const test = base.extend<{ pageErrors: string[] }>({
  pageErrors: async ({ page }, use) => {
    const errors = trackPageErrors(page);
    await installMockFreighter(page);
    await use(errors);
    expect(errors, "unexpected hydration or uncaught errors").toEqual([]);
  },
});

export { expect };
