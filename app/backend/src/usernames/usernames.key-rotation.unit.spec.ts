import { Test, TestingModule } from '@nestjs/testing';
import { Keypair } from '@stellar/stellar-sdk';
import { UsernamesService, buildKeyRotationChallenge } from './usernames.service';
import { SupabaseService } from '../supabase/supabase.service';
import { AppConfigService } from '../config';
import { DiscoveryCacheService } from './cache/discovery-cache.service';
import { KeyRotationError, KeyRotationErrorCode } from './errors';
import type { KeyRotationRecord } from './key-rotation.types';

/**
 * Issue #742: key rotation requires signatures from both the outgoing and the
 * incoming key over a domain-separated challenge, single-use nonces, and a
 * cancellation window for the outgoing key.
 */

const USERNAME = 'alice';
const ACTIVATION_DELAY_MS = 60_000;

describe('UsernamesService key rotation (issue #742)', () => {
  let service: UsernamesService;
  let oldKey: Keypair;
  let newKey: Keypair;
  let rotations: Map<string, KeyRotationRecord>;
  let nonces: Set<string>;
  let owners: Map<string, string>;
  let supabase: Record<string, jest.Mock>;

  beforeEach(async () => {
    oldKey = Keypair.random();
    newKey = Keypair.random();
    rotations = new Map();
    nonces = new Set();
    owners = new Map([[oldKey.publicKey(), USERNAME]]);

    supabase = {
      listUsernamesByPublicKey: jest.fn(async (publicKey: string) =>
        owners.has(publicKey)
          ? [{ id: '1', username: owners.get(publicKey), public_key: publicKey, created_at: '' }]
          : [],
      ),
      getKeyRotation: jest.fn(async (username: string) => rotations.get(username) ?? null),
      hasKeyRotationNonce: jest.fn(async (_username: string, nonce: string) => nonces.has(nonce)),
      upsertKeyRotation: jest.fn(async (record: KeyRotationRecord) => {
        rotations.set(record.username, { ...record });
        nonces.add(record.nonce);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsernamesService,
        { provide: SupabaseService, useValue: supabase },
        {
          provide: AppConfigService,
          useValue: { keyRotationActivationDelayMs: ACTIVATION_DELAY_MS },
        },
        {
          provide: DiscoveryCacheService,
          useValue: { invalidateForUsername: jest.fn() },
        },
      ],
    }).compile();

    service = module.get(UsernamesService);
  });

  function signedAnnouncement(overrides: Partial<{
    nonce: string;
    expiresAt: string;
    oldSignature: string | undefined;
    newSignature: string | undefined;
    newPublicKey: string;
  }> = {}) {
    const nonce = overrides.nonce ?? `nonce-${Math.random().toString(36).slice(2)}`;
    const expiresAt = overrides.expiresAt ?? new Date(Date.now() + 60_000).toISOString();
    const newPublicKey = overrides.newPublicKey ?? newKey.publicKey();
    const challenge = buildKeyRotationChallenge({
      username: USERNAME,
      oldKey: oldKey.publicKey(),
      newKey: newPublicKey,
      nonce,
      expiresAt,
    });
    const data = Buffer.from(challenge, 'utf8');
    const sign = (kp: Keypair) => kp.sign(data).toString('base64');
    return {
      username: USERNAME,
      publicKey: oldKey.publicKey(),
      newPublicKey,
      nonce,
      expiresAt,
      oldSignature: 'oldSignature' in overrides ? overrides.oldSignature : sign(oldKey),
      newSignature: 'newSignature' in overrides ? overrides.newSignature : sign(newKey),
    };
  }

  async function expectRotationError(promise: Promise<unknown>, code: KeyRotationErrorCode) {
    await expect(promise).rejects.toMatchObject({ code });
    await expect(promise).rejects.toBeInstanceOf(KeyRotationError);
  }

  it('announces a rotation when both keys sign the challenge', async () => {
    const status = await service.announceKeyRotation(signedAnnouncement());

    expect(status.status).toBe('announced');
    expect(status.newPublicKey).toBe(newKey.publicKey());
    expect(status.oldKeyAccepted).toBe(true);
    expect(supabase.upsertKeyRotation).toHaveBeenCalledTimes(1);
  });

  it('rejects a rotation missing the incoming key signature', async () => {
    await expectRotationError(
      service.announceKeyRotation(signedAnnouncement({ newSignature: undefined })),
      KeyRotationErrorCode.ROTATION_NOT_AUTHORIZED,
    );
    expect(rotations.size).toBe(0);
  });

  it('rejects a rotation where the outgoing key did not sign', async () => {
    const payload = signedAnnouncement();
    const wrongSigner = Keypair.random();
    const challenge = buildKeyRotationChallenge({
      username: USERNAME,
      oldKey: oldKey.publicKey(),
      newKey: newKey.publicKey(),
      nonce: payload.nonce,
      expiresAt: payload.expiresAt,
    });
    const forged = wrongSigner.sign(Buffer.from(challenge, 'utf8')).toString('base64');

    await expectRotationError(
      service.announceKeyRotation({ ...payload, oldSignature: forged }),
      KeyRotationErrorCode.ROTATION_NOT_AUTHORIZED,
    );
  });

  it('rejects an expired challenge', async () => {
    await expectRotationError(
      service.announceKeyRotation(
        signedAnnouncement({ expiresAt: new Date(Date.now() - 1_000).toISOString() }),
      ),
      KeyRotationErrorCode.CHALLENGE_EXPIRED,
    );
  });

  it('rejects a replayed nonce deterministically', async () => {
    const payload = signedAnnouncement({ nonce: 'fixed-nonce' });
    await service.announceKeyRotation(payload);
    rotations.clear();

    await expectRotationError(
      service.announceKeyRotation(payload),
      KeyRotationErrorCode.NONCE_REPLAYED,
    );
    await expectRotationError(
      service.announceKeyRotation(payload),
      KeyRotationErrorCode.NONCE_REPLAYED,
    );
  });

  it('rejects an incoming key that already controls a username', async () => {
    owners.set(newKey.publicKey(), 'bob');

    await expectRotationError(
      service.announceKeyRotation(signedAnnouncement()),
      KeyRotationErrorCode.ROTATION_KEY_IN_USE,
    );
  });

  it('rejects a second rotation while one is pending', async () => {
    await service.announceKeyRotation(signedAnnouncement());

    await expectRotationError(
      service.announceKeyRotation(signedAnnouncement()),
      KeyRotationErrorCode.ROTATION_ALREADY_PENDING,
    );
  });

  it('lets the outgoing key cancel during the activation delay', async () => {
    await service.announceKeyRotation(signedAnnouncement());

    const status = await service.revokeKeyRotation(USERNAME, oldKey.publicKey());

    expect(status.status).toBe('revoked');
    expect(status.oldKeyAccepted).toBe(false);
  });

  it('does not let the incoming key cancel a rotation', async () => {
    await service.announceKeyRotation(signedAnnouncement());
    owners.set(newKey.publicKey(), USERNAME);

    await expectRotationError(
      service.revokeKeyRotation(USERNAME, newKey.publicKey()),
      KeyRotationErrorCode.ROTATION_NOT_AUTHORIZED,
    );
  });

  it('refuses activation before the activation delay has elapsed', async () => {
    await service.announceKeyRotation(signedAnnouncement());

    await expectRotationError(
      service.activateKeyRotation(USERNAME, oldKey.publicKey()),
      KeyRotationErrorCode.NOT_EFFECTIVE,
    );
  });
});
