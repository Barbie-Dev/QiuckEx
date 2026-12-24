import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __resetAccountEpochForTests,
  accountNamespace,
  accountScopedStorageKey,
  beginAccountRequest,
  getAccountEpoch,
  getInFlightAccountRequestCount,
  setAccountPublicKey,
  subscribeAccountEpoch,
} from "./accountEpoch";

const ACCOUNT_A = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const ACCOUNT_B = "GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RITW6I7KF5MEO3M6JX5FAF";

/** A controllable promise, so tests can resolve responses out of order. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * Mimics a view that fetches for the active account and only applies the
 * response if that account is still current, which is how the real hooks behave.
 */
function startAccountFetch(
  label: string,
  responses: Map<string, ReturnType<typeof deferred<string>>>,
) {
  const request = beginAccountRequest();
  const response = deferred<string>();
  responses.set(label, response);
  const applied: { value: string | null } = { value: null };

  const done = response.promise.then((value) => {
    if (request.isCurrent()) {
      applied.value = value;
    }
    request.finish();
    return value;
  });

  return { applied, done, request };
}

describe("account epoch", () => {
  beforeEach(() => {
    __resetAccountEpochForTests();
  });

  afterEach(() => {
    __resetAccountEpochForTests();
  });

  it("increases the epoch on every real account change and ignores no-op changes", () => {
    const start = getAccountEpoch();
    expect(setAccountPublicKey(ACCOUNT_A)).toBe(true);
    expect(setAccountPublicKey(ACCOUNT_A)).toBe(false);
    expect(setAccountPublicKey(ACCOUNT_B)).toBe(true);
    expect(getAccountEpoch()).toBe(start + 2);
  });

  it("never decreases across A -> B -> A switches", () => {
    setAccountPublicKey(ACCOUNT_A);
    const afterA = getAccountEpoch();
    setAccountPublicKey(ACCOUNT_B);
    setAccountPublicKey(ACCOUNT_A);
    expect(getAccountEpoch()).toBeGreaterThan(afterA);
  });

  it("aborts in-flight requests started under the previous account", () => {
    setAccountPublicKey(ACCOUNT_A);
    const request = beginAccountRequest();
    expect(request.signal.aborted).toBe(false);
    expect(request.isCurrent()).toBe(true);

    setAccountPublicKey(ACCOUNT_B);

    expect(request.signal.aborted).toBe(true);
    expect(request.isCurrent()).toBe(false);
  });

  it("releases completed requests from tracking", () => {
    setAccountPublicKey(ACCOUNT_A);
    const request = beginAccountRequest();
    expect(getInFlightAccountRequestCount()).toBe(1);
    request.finish();
    expect(getInFlightAccountRequestCount()).toBe(0);
  });

  it("notifies listeners when the account changes", () => {
    const seen: number[] = [];
    const listener = () => seen.push(getAccountEpoch());
    const unsubscribe = subscribeAccountEpoch(listener);

    setAccountPublicKey(ACCOUNT_A);
    setAccountPublicKey(null);
    unsubscribe();
    setAccountPublicKey(ACCOUNT_B);

    expect(seen).toHaveLength(2);
  });
});

describe("account-scoped storage", () => {
  it("gives each account its own namespace", () => {
    expect(accountNamespace(ACCOUNT_A)).not.toBe(accountNamespace(ACCOUNT_B));
    expect(accountNamespace(null)).toBe("anon");
  });

  it("never puts the full public key into a storage key", () => {
    const key = accountScopedStorageKey("quickex-drafts", ACCOUNT_A);
    expect(key.startsWith("quickex-drafts:acct-")).toBe(true);
    expect(key).not.toContain(ACCOUNT_A);
    expect(key.length).toBeLessThan(ACCOUNT_A.length);
  });

  it("produces stable keys for the same account", () => {
    expect(accountScopedStorageKey("k", ACCOUNT_A)).toBe(
      accountScopedStorageKey("k", ACCOUNT_A),
    );
  });
});

describe("rapid A -> B -> A switching with out-of-order responses", () => {
  beforeEach(() => {
    __resetAccountEpochForTests();
  });

  afterEach(() => {
    __resetAccountEpochForTests();
  });

  it("drops a late response from A after the view has moved to B", async () => {
    const responses = new Map<string, ReturnType<typeof deferred<string>>>();
    setAccountPublicKey(ACCOUNT_A);
    const fetchA = startAccountFetch("A1", responses);

    setAccountPublicKey(ACCOUNT_B);
    const fetchB = startAccountFetch("B1", responses);

    // B answers first; A answers last, after the switch.
    responses.get("B1")!.resolve("data-for-B");
    await fetchB.done;
    responses.get("A1")!.resolve("data-for-A");
    await fetchA.done;

    expect(fetchB.applied.value).toBe("data-for-B");
    expect(fetchA.applied.value).toBeNull();
  });

  it("does not let an A response from before a round trip apply after returning to A", async () => {
    const responses = new Map<string, ReturnType<typeof deferred<string>>>();
    setAccountPublicKey(ACCOUNT_A);
    const firstA = startAccountFetch("A1", responses);

    setAccountPublicKey(ACCOUNT_B);
    setAccountPublicKey(ACCOUNT_A);
    const secondA = startAccountFetch("A2", responses);

    // The first A request is stale even though the account is A again.
    responses.get("A1")!.resolve("stale-A");
    responses.get("A2")!.resolve("fresh-A");
    await Promise.all([firstA.done, secondA.done]);

    expect(firstA.applied.value).toBeNull();
    expect(secondA.applied.value).toBe("fresh-A");
  });

  it("never renders A's response once B is active, even if both resolve", async () => {
    const responses = new Map<string, ReturnType<typeof deferred<string>>>();
    setAccountPublicKey(ACCOUNT_A);
    const fetchA = startAccountFetch("A1", responses);

    setAccountPublicKey(ACCOUNT_B);
    const fetchB = startAccountFetch("B1", responses);

    responses.get("A1")!.resolve("secret-for-A");
    responses.get("B1")!.resolve("data-for-B");
    await Promise.all([fetchA.done, fetchB.done]);

    const rendered = [fetchA.applied.value, fetchB.applied.value].filter(
      (v): v is string => v !== null,
    );
    expect(rendered).toEqual(["data-for-B"]);
  });
});
