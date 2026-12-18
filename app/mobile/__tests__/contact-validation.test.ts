import { Keypair } from '@stellar/stellar-base';
import {
  checkContactAddress,
  contactRequiresMemo,
  findDuplicateContact,
  parseContactQr,
} from '../services/contact-validation';

const pub = Keypair.random().publicKey();
const secret = Keypair.random().secret();

describe('contact validation', () => {
  it('rejects pasted secret keys with a security warning', () => {
    const r = checkContactAddress(secret);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('SECRET_KEY');
      expect(r.message).toMatch(/SECRET/);
    }
  });
  it('rejects bad checksums', () => {
    const bad = pub.slice(0, -1) + (pub.endsWith('A') ? 'B' : 'A');
    expect(checkContactAddress(bad).ok).toBe(false);
  });
  it('accepts valid public keys', () => {
    expect(checkContactAddress(` ${pub} `)).toEqual({ ok: true, address: pub });
  });
  it('detects duplicates', () => {
    const c = { id: '1', address: pub, nickname: 'a', createdAt: 0, updatedAt: 0 };
    expect(findDuplicateContact([c], pub)).toBe(c);
    expect(findDuplicateContact([c], pub, '1')).toBeUndefined();
  });
  it('enforces memo for memoRequired contacts', () => {
    expect(contactRequiresMemo({ memoRequired: true }, '')).toBe(true);
    expect(contactRequiresMemo({ memoRequired: true }, '123')).toBe(false);
    expect(contactRequiresMemo({ memoRequired: false }, '')).toBe(false);
  });
  it('parses QR payloads', () => {
    expect(parseContactQr(`web+stellar:pay?destination=${pub}&memo=7`)).toEqual({ address: pub, memo: '7' });
    expect(parseContactQr(pub).address).toBe(pub);
  });
});
