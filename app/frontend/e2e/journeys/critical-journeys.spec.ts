import {
  MOCK_OTHER_PUBLIC_KEY,
  MOCK_PUBLIC_KEY,
  mockApi,
  mockHorizon,
  test,
  expect,
} from "./fixtures";

// Keys mirrored from src/lib/linkGenerator.ts and src/lib/admin-auth.ts.
const FORM_DRAFT_STORAGE_KEY = "quickex:generator-form-draft";
const FORM_DRAFT_VERSION = 1;
// Account storage key that src/lib/publicKey.ts reads first.
const ACTIVE_PUBLIC_KEY_STORAGE_KEY = "quickex.publicKey";

test.describe("critical user journeys", () => {
  test("1. public profile loads and private profile degrades gracefully", async ({ page, pageErrors }) => {
    await mockApi(page, [
      { path: "/api/profiles/alice", body: { username: "alice", isPrivate: false, displayName: "Alice" } },
      { path: "/api/profiles/private-bob", status: 403, body: { error: "private" } },
    ]);

    await page.goto("/alice");
    await expect(page.getByText("Application error")).toHaveCount(0);
    await expect(page.locator("main")).toBeVisible();

    await page.goto("/private-bob");
    await expect(page.getByText("Application error")).toHaveCount(0);
    await expect(page.locator("main")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("2. generator restores a saved draft after reload", async ({ page, pageErrors }) => {
    await mockHorizon(page);
    await mockApi(page, []);

    await page.addInitScript(
      ([key, version]: [string, number]) => {
        if (sessionStorage.getItem("draft-seeded")) return;
        sessionStorage.setItem("draft-seeded", "1");
        localStorage.setItem(
          key,
          JSON.stringify({
            version,
            amount: "12.5",
            asset: "XLM",
            memo: "invoice-42",
            displayOptions: { advancedOpen: false, slippagePct: "0.5" },
            savedAt: new Date().toISOString(),
          }),
        );
      },
      [FORM_DRAFT_STORAGE_KEY, FORM_DRAFT_VERSION] as [string, number],
    );

    await page.goto("/generator");
    await expect(page.getByText("Restore draft")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("3. pay page renders with a connected mock wallet", async ({ page, pageErrors }) => {
    await mockHorizon(page);
    await mockApi(page, []);

    await page.goto(`/pay?to=${MOCK_PUBLIC_KEY}&amount=5&asset=XLM`);
    await expect(page.getByText("Application error")).toHaveCount(0);
    await expect(page.locator("main")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("4. expired payment link shows recovery actions", async ({ page, pageErrors }) => {
    await mockHorizon(page);
    await mockApi(page, [
      { path: "/api/payments/", body: { status: "expired" } },
    ]);

    await page.goto(`/alice/10`);
    await expect(page.getByText("Link Expired")).toBeVisible();
    await expect(page.getByRole("link", { name: "Go to Homepage" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Go Back" })).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("5. switching wallet accounts does not reuse the previous account's requests", async ({ page, pageErrors }) => {
    await mockHorizon(page);
    await mockApi(page, [
      { path: "/api/activity", body: { items: [], degraded: false, nextCursor: null } },
    ]);

    await page.addInitScript(
      ([key, value]: [string, string]) => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, value);
      },
      [ACTIVE_PUBLIC_KEY_STORAGE_KEY, MOCK_PUBLIC_KEY] as [string, string],
    );
    await page.goto("/dashboard");
    await expect(page.getByText("Application error")).toHaveCount(0);

    // Switch accounts the same way the app persists it, then reload so every
    // account-scoped query runs under the new key.
    await page.evaluate(
      ([key, value]: [string, string]) => localStorage.setItem(key, value),
      [ACTIVE_PUBLIC_KEY_STORAGE_KEY, MOCK_OTHER_PUBLIC_KEY] as [string, string],
    );

    const requestUrls: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/")) requestUrls.push(request.url());
    });
    await page.reload();
    await expect(page.getByText("Application error")).toHaveCount(0);

    expect(requestUrls.some((url) => url.includes(MOCK_PUBLIC_KEY))).toBe(false);
    expect(pageErrors).toEqual([]);
  });

  test("6. admin route fails closed for non-admin sessions", async ({ page, pageErrors }) => {
    await mockHorizon(page);
    await mockApi(page, []);

    await page.goto("/admin");
    await page.waitForURL((url) => url.pathname === "/", { timeout: 15_000 });
    await expect(page.getByText("Application error")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

});
