import fc from "fast-check";
import {
  RESPONSE_BODY_MAX_BYTES,
  capUtf8Bytes,
  redactResponseBody,
  sanitizeDeep,
  sanitizeLogText,
  scrubSecretValues,
  truncateStellarPublicKeys,
} from "../webhook-payload-redaction";

/**
 * Issue #740 (INV-19): no secret pattern may survive serialization at any
 * nesting depth, and full Stellar public keys must be truncated in logs.
 */

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const stellarSecretArb = fc
  .array(fc.constantFrom(...BASE32.split("")), { minLength: 55, maxLength: 55 })
  .map((chars) => `S${chars.join("")}`);

const stellarPublicArb = fc
  .array(fc.constantFrom(...BASE32.split("")), { minLength: 55, maxLength: 55 })
  .map((chars) => `G${chars.join("")}`);

const bearerArb = fc
  .stringMatching(/^[A-Za-z0-9._~+/-]{8,40}$/)
  .map((token) => `Bearer ${token}`);

const whsecArb = fc
  .stringMatching(/^[A-Za-z0-9]{16,40}$/)
  .map((suffix) => `whsec_${suffix}`);

const secretArb = fc.oneof(stellarSecretArb, bearerArb, whsecArb);

/** Filler text that cannot itself form a secret pattern. */
const fillerArb = fc.stringMatching(/^[a-z0-9 ,.:{}\[\]"-]{0,40}$/);

/** Build an arbitrary JSON-like tree with a secret planted at a given depth. */
function nest(leaf: unknown, depth: number, asArray: boolean[]): unknown {
  let node: unknown = leaf;
  for (let level = 0; level < depth; level += 1) {
    node = asArray[level % asArray.length]
      ? [node, "filler"]
      : { wrapper: node, label: "filler" };
  }
  return node;
}

/** Stringify and check that no secret-shaped value is left behind. */
function expectNoSecretPatterns(serialized: string): void {
  expect(serialized).not.toMatch(/S[A-Z2-7]{55}/);
  expect(serialized).not.toMatch(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/i);
  expect(serialized).not.toMatch(/whsec_[A-Za-z0-9]{16,}/);
}

describe("webhook payload redaction (fuzz, INV-19)", () => {
  it("removes a planted secret at any nesting depth", () => {
    fc.assert(
      fc.property(
        secretArb,
        fc.integer({ min: 0, max: 12 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
        (secret, depth, shape) => {
          const tree = nest(secret, depth, shape);
          const sanitized = sanitizeDeep(tree);
          expectNoSecretPatterns(JSON.stringify(sanitized));
        },
      ),
      { numRuns: 500 },
    );
  });

  it("removes secrets embedded in raw strings", () => {
    fc.assert(
      fc.property(
        fillerArb,
        secretArb,
        fillerArb,
        (before, secret, after) => {
          const scrubbed = scrubSecretValues(`${before} ${secret} ${after}`);
          expectNoSecretPatterns(scrubbed);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("keeps a stored response body within the 2 KiB UTF-8 cap", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 4000 }), (body) => {
        const stored = redactResponseBody(body, RESPONSE_BODY_MAX_BYTES);
        if (stored === undefined) return;
        expect(Buffer.byteLength(stored, "utf8")).toBeLessThanOrEqual(
          RESPONSE_BODY_MAX_BYTES,
        );
      }),
      { numRuns: 300 },
    );
  });

  it("never splits a multi-byte character when capping", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 2000 }), (text) => {
        const capped = capUtf8Bytes(text, 100);
        expect(capped).not.toContain("\uFFFD");
      }),
      { numRuns: 300 },
    );
  });

  it("truncates full Stellar public keys in log output", () => {
    fc.assert(
      fc.property(stellarPublicArb, (publicKey) => {
        const logged = sanitizeLogText(`account ${publicKey} settled`);
        expect(logged).not.toContain(publicKey);
        expect(logged).toContain(
          `${publicKey.slice(0, 4)}...${publicKey.slice(-4)}`,
        );
      }),
      { numRuns: 300 },
    );
  });

  it("shortens public keys only through the display helper", () => {
    // Routing keeps the full key; only display helpers shorten it.
    const key = `G${"A".repeat(55)}`;
    expect(truncateStellarPublicKeys(key)).toBe("GAAA...AAAA");
    expect(key).toHaveLength(56);
  });
});
