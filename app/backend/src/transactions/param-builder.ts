import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';

/**
 * Domain prefix v2 for canonical nonce payloads.
 *
 * Byte encoding (all fields concatenated, no length prefixes):
 *   "QUICKEX_NONCE_V2" (16 bytes, ASCII)
 *   || network_id (32 bytes, raw XDR Hash bytes)
 *   || contract_address (32 bytes, raw contract ID bytes)
 *   || nonce (8 bytes, big-endian u64)
 *   || payload (variable length, raw bytes)
 *
 * This mirrors `domain_prefix_v2` / `build_canonical_payload` in
 * `app/contract/contracts/quickex/src/nonce.rs` so backend and contract
 * produce byte-identical digests. Binding the network ID and contract
 * address prevents cross-network replay (Testnet <-> Mainnet <-> Futurenet).
 */
export const NONCE_DOMAIN_PREFIX_V2 = Buffer.from('QUICKEX_NONCE_V2', 'ascii');

export interface CanonicalNoncePayloadInput {
  /** 32-byte Stellar network ID (e.g. from `env.ledger().network_id()`). */
  networkId: Buffer;
  /** 32-byte contract address (raw contract ID bytes). */
  contractAddress: Buffer;
  /** Nonce value (u64). */
  nonce: bigint;
  /** Arbitrary payload bytes to bind to the nonce. */
  payload: Buffer;
}

/**
 * Build the v2 canonical nonce payload with network passphrase and chain-ID
 * binding. Throws if the network ID or contract address is not 32 bytes.
 */
export function buildCanonicalNoncePayload(input: CanonicalNoncePayloadInput): Buffer {
  const { networkId, contractAddress, nonce, payload } = input;

  if (networkId.length !== 32) {
    throw new Error(`networkId must be 32 bytes, got ${networkId.length}`);
  }
  if (contractAddress.length !== 32) {
    throw new Error(`contractAddress must be 32 bytes, got ${contractAddress.length}`);
  }

  const nonceBuf = Buffer.alloc(8);
  nonceBuf.writeBigUInt64BE(nonce);

  return Buffer.concat([
    NONCE_DOMAIN_PREFIX_V2,
    networkId,
    contractAddress,
    nonceBuf,
    payload,
  ]);
}

/**
 * Convert a Stellar network passphrase to its 32-byte network ID (SHA-256 of
 * the passphrase), matching `env.ledger().network_id()` on-chain.
 */
export function networkIdFromPassphrase(passphrase: string): Buffer {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHash } = require('crypto') as typeof import('crypto');
  return createHash('sha256').update(passphrase, 'utf8').digest();
}

/**
 * Extract the raw 32-byte contract ID from a Stellar contract address string.
 */
export function contractAddressToBytes(contractAddress: string): Buffer {
  const scAddress = Address.fromString(contractAddress).toScAddress();
  const contractId = scAddress.contractId();
  if (!contractId) {
    throw new Error(`Address is not a contract address: ${contractAddress}`);
  }
  return Buffer.from(contractId);
}

/**
 * Build a canonical nonce payload from a network passphrase and contract
 * address string, for use by backend transaction composition.
 */
export function buildCanonicalNoncePayloadFromStrings(params: {
  networkPassphrase: string;
  contractAddress: string;
  nonce: bigint;
  payload: Buffer;
}): Buffer {
  return buildCanonicalNoncePayload({
    networkId: networkIdFromPassphrase(params.networkPassphrase),
    contractAddress: contractAddressToBytes(params.contractAddress),
    nonce: params.nonce,
    payload: params.payload,
  });
}

/**
 * Encode a canonical nonce payload as an XDR ScVal for contract invocation.
 */
export function canonicalNoncePayloadToScVal(payload: Buffer): xdr.ScVal {
  return nativeToScVal(payload, { type: 'bytes' });
}
