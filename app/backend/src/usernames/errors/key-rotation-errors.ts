export enum KeyRotationErrorCode {
  /** The incoming key is missing, malformed, or equal to the current key. */
  INVALID_NEW_KEY = "INVALID_NEW_KEY",
  /** The nonce is missing. */
  INVALID_NONCE = "INVALID_NONCE",
  /** The challenge nonce was already consumed for this username. */
  NONCE_REPLAYED = "NONCE_REPLAYED",
  /** The challenge expiry is in the past or outside the 5-minute TTL. */
  CHALLENGE_EXPIRED = "CHALLENGE_EXPIRED",
  /** A signature is missing or does not verify against its key. */
  ROTATION_NOT_AUTHORIZED = "ROTATION_NOT_AUTHORIZED",
  /** The incoming key already controls a username. */
  ROTATION_KEY_IN_USE = "ROTATION_KEY_IN_USE",
  /** A rotation is already announced and has not yet been activated or cancelled. */
  ROTATION_ALREADY_PENDING = "ROTATION_ALREADY_PENDING",
  /** The rotation has already been activated. */
  ROTATION_ALREADY_ACTIVE = "ROTATION_ALREADY_ACTIVE",
  /** No rotation has been announced for this username. */
  NOT_ANNOUNCED = "NOT_ANNOUNCED",
  /** Activation was attempted before the activation delay elapsed. */
  NOT_EFFECTIVE = "NOT_EFFECTIVE",
  /** The rotation was cancelled. */
  ROTATION_REVOKED = "ROTATION_REVOKED",
  /** Cancellation was attempted after the activation delay elapsed. */
  CANCEL_WINDOW_CLOSED = "CANCEL_WINDOW_CLOSED",
}

export class KeyRotationError extends Error {
  constructor(
    public readonly code: KeyRotationErrorCode,
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = "KeyRotationError";
  }
}
