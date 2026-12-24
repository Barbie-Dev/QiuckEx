import { StrKey } from '@stellar/stellar-base';
import type { Contact } from '../types/contact';

export type ContactAddressCheck =
  | { ok: true; address: string }
  | { ok: false; code: 'EMPTY' | 'SECRET_KEY' | 'INVALID'; message: string };

export const SECRET_KEY_WARNING =
  'This looks like a Stellar SECRET key (starts with "S"). Never paste a secret key into any app. Clear this field and enter the public address (starts with "G") instead.';

/** Validate a pasted contact address; secret keys are rejected immediately. */
export function checkContactAddress(input: string): ContactAddressCheck {
  const address = input.trim();
  if (!address) return { ok: false, code: 'EMPTY', message: 'Address is required' };
  if (address.startsWith('S') && StrKey.isValidEd25519SecretSeed(address)) {
    return { ok: false, code: 'SECRET_KEY', message: SECRET_KEY_WARNING };
  }
  if (address.startsWith('S') && address.length === 56) {
    return { ok: false, code: 'SECRET_KEY', message: SECRET_KEY_WARNING };
  }
  if (!StrKey.isValidEd25519PublicKey(address)) {
    return { ok: false, code: 'INVALID', message: 'Invalid Stellar address (checksum failed)' };
  }
  return { ok: true, address };
}

/** Find an existing contact with the same address (excluding `excludeId`). */
export function findDuplicateContact(
  contacts: Contact[],
  address: string,
  excludeId?: string,
): Contact | undefined {
  const a = address.trim();
  return contacts.find(c => c.id !== excludeId && c.address === a);
}

/** True when a send to this address must carry a memo. */
export function contactRequiresMemo(contact: Pick<Contact, 'memoRequired'> | undefined, memo?: string): boolean {
  return !!contact?.memoRequired && !(memo && memo.trim());
}

/** Extract a G... address from a QR payload (web+stellar:pay, profile URL, or raw). */
export function parseContactQr(payload: string): { address?: string; nickname?: string; memo?: string } {
  const text = payload.trim();
  const raw = checkContactAddress(text);
  if (raw.ok) return { address: raw.address };
  try {
    const url = new URL(text.replace(/^web\+stellar:/i, 'https://stellar.invalid/'));
    const dest = url.searchParams.get('destination') ?? url.searchParams.get('address');
    const memo = url.searchParams.get('memo') ?? undefined;
    if (dest && checkContactAddress(dest).ok) return { address: dest.trim(), memo };
    const seg = url.pathname.split('/').filter(Boolean).pop();
    if (seg && checkContactAddress(seg).ok) return { address: seg };
    if (seg && /^[a-z0-9_]{3,32}$/i.test(seg)) return { nickname: seg };
  } catch {
    /* not a URL */
  }
  return {};
}
