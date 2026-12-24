import { defineConfig, devices } from "@playwright/test";

const PORT = 3174;
const API_URL = "http://127.0.0.1:4001";

/**
 * Critical-user-journey suite. Every backend and Horizon call is mocked in
 * the browser (see e2e/journeys/fixtures.ts), so runs are deterministic and
 * do not need a live API.
 */
export default defineConfig({
  testDir: "e2e/journeys",
  testMatch: "**/*.spec.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never", outputFolder: "playwright-report" }]]
    : "list",
  outputDir: "test-results/journeys",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    reducedMotion: "reduce",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } },
    },
  ],
  webServer: {
    command: `npm run dev -- --hostname 127.0.0.1 --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: {
      NEXT_PUBLIC_QUICKEX_API_URL: API_URL,
      NEXT_PUBLIC_STELLAR_NETWORK: "testnet",
      NEXT_PUBLIC_ERROR_REPORTING_ENABLED: "false",
    },
  },
});
