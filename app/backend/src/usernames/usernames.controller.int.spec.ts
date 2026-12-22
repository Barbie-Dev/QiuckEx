import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { UsernamesController } from './usernames.controller';
import { UsernamesService } from './usernames.service';
import {
  UsernameConflictError,
  UsernameLimitExceededError,
  UsernameClaimInvalidError,
} from './errors';
import { createInMemorySeedStore } from '../testing/in-memory-seed.store';
import { createTestIsolation } from '../testing/test-isolation.util';
import {
  type FeaturedProfileResult,
  type SearchProfileResult,
  type TrendingCreatorResult,
  type UsernameRow,
} from './usernames.repository';
import { UsernameErrorCode, UsernameValidationError } from './errors';

describe('UsernamesController', () => {
  let controller: UsernamesController;
  let usernamesService: jest.Mocked<UsernamesService>;
  let eventEmitter: jest.Mocked<EventEmitter2>;
  let isolation: ReturnType<typeof createTestIsolation>;
  let seed: ReturnType<typeof createInMemorySeedStore>['rows'];
  let validPublicKey: string;

  beforeEach(async () => {
    const store = createInMemorySeedStore();
    isolation = createTestIsolation(store.client);
    await isolation.seed();

    seed = store.rows;
    validPublicKey = seed('users')[0].public_key as string;
    jest.clearAllMocks();

    const mockCreate = jest.fn().mockResolvedValue({ ok: true });
    const mockVerifyAndCreateClaim = jest.fn().mockResolvedValue({ ok: true });
    const mockListByPublicKey = jest.fn().mockResolvedValue([]);
    const mockGetTrendingCreators = jest.fn().mockResolvedValue({ data: [], next_cursor: null, has_more: false });
    const mockGetRecentlyActiveUsers = jest.fn().mockResolvedValue({ data: [], next_cursor: null, has_more: false });
    const mockGetFeaturedCreators = jest.fn().mockResolvedValue({ data: [], next_cursor: null, has_more: false });
    const mockUpdateProfile = jest.fn().mockResolvedValue({ ok: true });
    const mockEmit = jest.fn();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsernamesController],
      providers: [
        {
          provide: UsernamesService,
          useValue: {
            create: mockCreate,
            verifyAndCreateClaim: mockVerifyAndCreateClaim,
            listByPublicKey: mockListByPublicKey,
            getTrendingCreators: mockGetTrendingCreators,
            getRecentlyActiveUsers: mockGetRecentlyActiveUsers,
            getFeaturedCreators: mockGetFeaturedCreators,
            getPublicProfile: jest.fn(),
            getProfileByUsername: jest.fn(),
          },
        },
        {
          provide: EventEmitter2,
          useValue: { emit: mockEmit },
        },
      ],
    }).compile();

    controller = module.get<UsernamesController>(UsernamesController);
    usernamesService = module.get(UsernamesService) as jest.Mocked<UsernamesService>;
    eventEmitter = module.get(EventEmitter2) as jest.Mocked<EventEmitter2>;
  });

  afterEach(async () => {
    await isolation.cleanup();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('createUsername', () => {
    it('returns 201 and ok: true on success', async () => {
      const body = { username: 'alice_123', publicKey: validPublicKey };
      const result = await controller.createUsername(body);
      expect(result).toEqual({ ok: true });
      expect(usernamesService.create).toHaveBeenCalledWith('alice_123', validPublicKey);
      // The `username.claimed` event is now staged in the transactional outbox
      // by the service and dispatched asynchronously, so the controller must no
      // longer emit it directly.
      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        'username.claimed',
        expect.anything(),
      );
    });

    it('throws ConflictException when username is already taken', async () => {
      usernamesService.create.mockRejectedValueOnce(
        new UsernameConflictError('taken'),
      );
      const body = { username: 'taken', publicKey: validPublicKey };
      const err = await controller.createUsername(body).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.response).toMatchObject({
        code: 'USERNAME_CONFLICT',
        message: expect.stringContaining('taken'),
      });
    });

    it('throws ForbiddenException when wallet limit exceeded', async () => {
      usernamesService.create.mockRejectedValueOnce(
        new UsernameLimitExceededError(validPublicKey, 2),
      );
      const body = { username: 'newuser', publicKey: validPublicKey };
      const err = await controller.createUsername(body).catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.response).toMatchObject({ code: 'USERNAME_LIMIT_EXCEEDED' });
    });
  });

  describe('claimUsername', () => {
    it('verifies and creates a claim, then emits username.claimed', async () => {
      const body = {
        username: 'alice_123',
        signature: `${Date.now()}.base64-signature`,
        publicKey: validPublicKey,
      };

      await expect(controller.claimUsername(body)).resolves.toEqual({ ok: true });
      expect(usernamesService.verifyAndCreateClaim).toHaveBeenCalledWith(
        body.username,
        body.signature,
        body.publicKey,
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'username.claimed',
        expect.objectContaining({ username: body.username, publicKey: body.publicKey }),
      );
    });

    it('rejects an invalid claim signature', async () => {
      usernamesService.verifyAndCreateClaim.mockRejectedValueOnce(
        new UsernameClaimInvalidError(),
      );

      const err = await controller.claimUsername({
        username: 'alice_123',
        signature: 'expired.signature',
        publicKey: validPublicKey,
      }).catch((error) => error);

      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.response).toMatchObject({ code: 'USERNAME_CLAIM_INVALID' });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('rejects a taken username', async () => {
      usernamesService.verifyAndCreateClaim.mockRejectedValueOnce(
        new UsernameConflictError('alice_123'),
      );

      const err = await controller.claimUsername({
        username: 'alice_123',
        signature: `${Date.now()}.base64-signature`,
        publicKey: validPublicKey,
      }).catch((error) => error);

      expect(err).toBeInstanceOf(ConflictException);
      expect(err.response).toMatchObject({ code: 'USERNAME_CONFLICT' });
    });
  });

  describe('listUsernames', () => {
    it('returns usernames for wallet from the seeded dataset', async () => {
      const rows = seed('usernames').filter(
        (u) => u.public_key === validPublicKey,
      ) as unknown as UsernameRow[];
      usernamesService.listByPublicKey.mockResolvedValueOnce(rows);
      const result = await controller.listUsernames({ publicKey: validPublicKey });
      expect(result).toEqual({ usernames: rows });
      expect(usernamesService.listByPublicKey).toHaveBeenCalledWith(validPublicKey);
    });
  });

  describe('getTrendingCreators', () => {
    it('maps ranked creators to the response shape and forwards pagination info', async () => {
      const creators = seed('usernames').filter(
        (u) => u.is_public === true,
      ) as unknown as TrendingCreatorResult[];
      usernamesService.getTrendingCreators.mockResolvedValueOnce({
        data: creators,
        next_cursor: 'next-page-cursor',
        has_more: true,
      });

      const result = await controller.getTrendingCreators({ timeWindowHours: 24, limit: 10 });

      expect(usernamesService.getTrendingCreators).toHaveBeenCalledWith(24, 10, undefined);
      expect(result.creators).toEqual(
        creators.map((u) => ({
          id: u.id,
          username: u.username,
          publicKey: u.public_key,
          lastActiveAt: u.last_active_at || u.created_at,
          createdAt: u.created_at,
          transactionVolume: u.transaction_volume,
          transactionCount: u.transaction_count,
        })),
      );
      expect(result.timeWindowHours).toBe(24);
      expect(result.next_cursor).toBe('next-page-cursor');
      expect(result.has_more).toBe(true);
    });
  });

  describe('getRecentlyActive', () => {
    it('maps recently active users to the response shape and forwards pagination info', async () => {
      const users = seed('usernames') as unknown as SearchProfileResult[];
      usernamesService.getRecentlyActiveUsers.mockResolvedValueOnce({
        data: users,
        next_cursor: null,
        has_more: false,
      });

      const result = await controller.getRecentlyActive({ timeWindowHours: 24, limit: 10 });

      expect(usernamesService.getRecentlyActiveUsers).toHaveBeenCalledWith(24, 10, undefined);
      expect(result.users).toEqual(
        users.map((u) => ({
          id: u.id,
          username: u.username,
          publicKey: u.public_key,
          lastActiveAt: u.last_active_at || u.created_at,
          createdAt: u.created_at,
        })),
      );
      expect(result.has_more).toBe(false);
      expect(result.next_cursor).toBeNull();
    });
  });

  describe('updateProfile', () => {
    const body = {
      publicKey: validPublicKey,
      displayName: 'Alice',
      bio: 'Hello world',
    };

    it('returns ok: true on success', async () => {
      const result = await controller.updateProfile(body);
      expect(result).toEqual({ ok: true });
      expect(usernamesService.updateProfile).toHaveBeenCalledWith(
        validPublicKey,
        expect.objectContaining({ displayName: 'Alice', bio: 'Hello world' }),
      );
    });

    it('throws ConflictException with USERNAME_CONFLICT on conflict', async () => {
      usernamesService.updateProfile.mockRejectedValueOnce(
        new UsernameConflictError('taken'),
      );
      const err = await controller.updateProfile(body).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.response).toMatchObject({ code: 'USERNAME_CONFLICT' });
    });

    it('throws ForbiddenException with USERNAME_NOT_OWNED when not owned', async () => {
      usernamesService.updateProfile.mockRejectedValueOnce(
        new ForbiddenException({
          code: 'USERNAME_NOT_OWNED',
          message: 'Profile not owned by wallet',
        }),
      );
      const err = await controller.updateProfile(body).catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.response).toMatchObject({ code: 'USERNAME_NOT_OWNED' });
    });

    it('throws BadRequestException with USERNAME_PROFILE_INVALID on malformed payload', async () => {
      usernamesService.updateProfile.mockRejectedValueOnce(
        new BadRequestException({
          code: 'USERNAME_PROFILE_INVALID',
          message: 'Invalid profile payload',
        }),
      );
      const err = await controller.updateProfile(body).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.response).toMatchObject({ code: 'USERNAME_PROFILE_INVALID' });
    });

    it('throws ServiceUnavailableException with USERNAME_DEPENDENCY_UNAVAILABLE on dependency failure', async () => {
      usernamesService.updateProfile.mockRejectedValueOnce(
        new ServiceUnavailableException({
          code: 'USERNAME_DEPENDENCY_UNAVAILABLE',
          message: 'Dependency unavailable',
        }),
      );
      const err = await controller.updateProfile(body).catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.response).toMatchObject({
        code: 'USERNAME_DEPENDENCY_UNAVAILABLE',
      });
    });
  });

  describe('getFeaturedCreators', () => {
    it('maps featured creators to the response shape and forwards pagination info', async () => {
      const creators = seed('usernames').filter(
        (u) => u.featured_rank !== null,
      ) as unknown as FeaturedProfileResult[];
      usernamesService.getFeaturedCreators.mockResolvedValueOnce({
        data: creators,
        next_cursor: null,
        has_more: false,
      });

      const result = await controller.getFeaturedCreators({ limit: 10 });

      expect(usernamesService.getFeaturedCreators).toHaveBeenCalledWith(10, undefined);
      expect(result.profiles).toEqual(
        creators.map((u) => ({
          id: u.id,
          username: u.username,
          publicKey: u.public_key,
          lastActiveAt: u.last_active_at || u.created_at,
          createdAt: u.created_at,
          featuredRank: u.featured_rank,
        })),
      );
      expect(result.has_more).toBe(false);
    });
  });

  describe('getProfile (public profile)', () => {
    const validProfile = {
      id: 'id-1',
      username: 'alice_123',
      public_key: 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB',
      is_public: true,
      created_at: '2025-01-01T00:00:00.000Z',
      last_active_at: '2025-01-01T00:00:00.000Z',
      primary_color: '#6366f1',
      avatar_url: 'https://cdn.example.com/avatar.png',
      bio: 'Building payments',
      twitter_handle: 'stellarorg',
      discord_handle: 'user#1234',
      github_handle: 'stellar',
    };

    it('returns full camelCase profile for public profile', async () => {
      usernamesService.getPublicProfile.mockResolvedValueOnce(validProfile);

      const result = await controller.getProfile('alice_123');

      expect(result).toEqual(validProfile);
      expect(usernamesService.getPublicProfile).toHaveBeenCalledWith('alice_123');
    });

    it('returns trimmed shape { username, isPublic: false } for private profile', async () => {
      usernamesService.getPublicProfile.mockResolvedValueOnce(null);
      usernamesService.getProfileByUsername.mockResolvedValueOnce({
        id: 'id-2',
        username: 'private_user',
        public_key: 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7AAA',
        created_at: '2025-01-01T00:00:00.000Z',
        is_public: false,
        last_active_at: null,
      });

      const result = await controller.getProfile('private_user');

      expect(result).toEqual({
        username: 'private_user',
        isPublic: false,
      });
      expect(usernamesService.getPublicProfile).toHaveBeenCalledWith('private_user');
      expect(usernamesService.getProfileByUsername).toHaveBeenCalledWith('private_user');
    });

    it('throws NotFoundException for non-existent username', async () => {
      usernamesService.getPublicProfile.mockResolvedValueOnce(null);
      usernamesService.getProfileByUsername.mockRejectedValueOnce(
        new UsernameValidationError(UsernameErrorCode.NOT_FOUND, 'Username not found', 'username'),
      );

      const err = await controller.getProfile('nonexistent').catch((e) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err.response).toMatchObject({
        code: UsernameErrorCode.NOT_FOUND,
        message: 'Username not found',
      });
    });
  });
});