/**
 * Key rotation types shared by the usernames service and Supabase storage.
 *
 * Kept separate so the storage layer can depend on them without importing the
 * service. Status values match the `username_key_rotations.status` check
 * constraint.
 */
export type KeyRotationStatusValue = "announced" | "effective" | "revoked" | "expired";

export interface KeyRotationRecord {
  username: string;
  publicKey: string;
  newPublicKey: string;
  status: KeyRotationStatusValue;
  announcedAt: string;
  /** Earliest time the rotation may be activated. Cancellation is allowed until then. */
  effectiveAt: string;
  /** Until this instant the outgoing key is still accepted. */
  graceEndsAt: string | null;
  activatedAt: string | null;
  revokedAt: string | null;
  /** Nonce of the signed announcement; single-use per username. */
  nonce: string;
}

export interface KeyRotationStatus {
  username: string;
  publicKey: string;
  newPublicKey: string | null;
  status: KeyRotationStatusValue | "none";
  announcedAt: string | null;
  graceEndsAt: string | null;
  activatedAt: string | null;
  revokedAt: string | null;
  oldKeyAccepted: boolean;
}
