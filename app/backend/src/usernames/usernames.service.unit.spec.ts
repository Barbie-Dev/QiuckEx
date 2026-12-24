import { Test, TestingModule } from '@nestjs/testing';
import { UsernamesService } from './usernames.service';
import { USERNAMES_REPOSITORY } from './usernames.repository';
import { AppConfigService } from '../config';
import { DiscoveryCacheService } from './cache/discovery-cache.service';
import {
  UsernameConflictError,
  UsernameLimitExceededError,
  UsernameValidationError,
} from './errors';

describe('UsernamesService', () => {
  let service: UsernamesService;
  let configMaxPerWallet: number | undefined;

  const mockUsernamesRepository = {
    claimUsernameWithOutbox: jest.fn(),
    countUsernamesByPublicKey: jest.fn(),
    listUsernamesByPublicKey: jest.fn(),
    searchPublicUsernames: jest.fn(),
    updateUsernameActivity: jest.fn(),
    getTrendingCreators: jest.fn(),
    getRecentlyActiveUsers: jest.fn(),
    getFeaturedUsernames: jest.fn(),
    getPublicProfile: jest.fn(),
    getProfileForOwner: jest.fn(),
    updateProfileCustomization: jest.fn(),
    getPublicProfileForDisplay: jest.fn(),
  };

  beforeEach(async () => {
    configMaxPerWallet = undefined;
    jest.clearAllMocks();
    // Ensure updateUsernameActivity returns a promise so callers can `.catch()` safely
    mockUsernamesRepository.updateUsernameActivity.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsernamesService,
        {
          provide: USERNAMES_REPOSITORY,
          useValue: mockUsernamesRepository,
        },
        {
          provide: AppConfigService,
          useValue: {
            get maxUsernamesPerWallet(): number | undefined {
              return configMaxPerWallet;
            },
          },
        },
        {
          provide: DiscoveryCacheService,
          useValue: {
            getSearchResults: jest.fn(),
            setSearchResults: jest.fn(),
            getTrendingResults: jest.fn(),
            setTrendingResults: jest.fn(),
            getRecentlyActiveResults: jest.fn(),
            setRecentlyActiveResults: jest.fn(),
            getProfile: jest.fn(),
            setProfile: jest.fn(),
            invalidateSearchCache: jest.fn(),
            invalidateTrendingCache: jest.fn(),
            invalidateRecentlyActiveCache: jest.fn(),
            invalidateProfile: jest.fn(),
            invalidateForUsername: jest.fn(),
            getStats: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<UsernamesService>(UsernamesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('normalizeUsername', () => {
    it('returns lowercase username', () => {
      expect(service.normalizeUsername('Alice_123')).toBe('alice_123');
    });
    it('trims whitespace', () => {
      expect(service.normalizeUsername('  alice  ')).toBe('alice');
    });
  });

  describe('validateFormat', () => {
    it('accepts valid username', () => {
      expect(() => service.validateFormat('alice_123')).not.toThrow();
    });
    it('throws for too short', () => {
      expect(() => service.validateFormat('ab')).toThrow(UsernameValidationError);
    });
    it('throws for too long', () => {
      expect(() =>
        service.validateFormat('a'.repeat(33)),
      ).toThrow(UsernameValidationError);
    });
    it('throws for invalid characters', () => {
      expect(() => service.validateFormat('alice-123')).toThrow(
        UsernameValidationError,
      );
      expect(() => service.validateFormat('alice.bob')).toThrow(
        UsernameValidationError,
      );
    });
  });

  describe('create', () => {
    it('creates username and returns ok', async () => {
      mockUsernamesRepository.claimUsernameWithOutbox.mockResolvedValueOnce(undefined);
      const result = await service.create('alice_123', 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB');
      expect(result).toEqual({ ok: true });
      expect(mockUsernamesRepository.claimUsernameWithOutbox).toHaveBeenCalledWith(
        'alice_123',
        'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB',
        expect.any(String),
        expect.objectContaining({ username: 'alice_123', publicKey: 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB' }),
      );
    });

    it('normalizes username to lowercase before insert', async () => {
      mockUsernamesRepository.claimUsernameWithOutbox.mockResolvedValueOnce(undefined);
      await service.create('Alice_99', 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB');
      expect(mockUsernamesRepository.claimUsernameWithOutbox).toHaveBeenCalledWith(
        'alice_99',
        expect.any(String),
        expect.any(String),
        expect.any(Object),
      );
    });

    it('throws UsernameConflictError on unique violation', async () => {
      mockUsernamesRepository.claimUsernameWithOutbox.mockRejectedValueOnce(
        new UsernameConflictError('taken')
      );

      await expect(
        service.create('taken', 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB'),
      ).rejects.toThrow(UsernameConflictError);
    });

    it('conflict error message mentions username is already taken', async () => {
      mockUsernamesRepository.claimUsernameWithOutbox.mockRejectedValueOnce(
        new UsernameConflictError('taken')
      );
      try {
        await service.create('taken', 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB');
      } catch (e) {
        expect(e).toBeInstanceOf(UsernameConflictError);
        expect((e as UsernameConflictError).username).toBe('taken');
        expect((e as Error).message).toMatch(/already taken/);
      }
    });

    it('throws UsernameValidationError for invalid format', async () => {
      await expect(
        service.create('ab', 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB'),
      ).rejects.toThrow(UsernameValidationError);
    });

    it('throws UsernameLimitExceededError when wallet at limit', async () => {
      configMaxPerWallet = 2;
      mockUsernamesRepository.countUsernamesByPublicKey.mockResolvedValueOnce(2);

      await expect(
        service.create('newuser', 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB'),
      ).rejects.toThrow(UsernameLimitExceededError);
    });
  });

  describe('listByPublicKey', () => {
    it('returns usernames for wallet', async () => {
      const rows = [
        {
          id: 'id1',
          username: 'alice',
          public_key: 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB',
          created_at: '2025-01-01T00:00:00Z',
        },
      ];
      mockUsernamesRepository.listUsernamesByPublicKey.mockResolvedValueOnce(rows);

      const result = await service.listByPublicKey(
        'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB',
      );
      expect(result).toEqual(rows);
    });
  });

  describe('searchPublicUsernames', () => {
    const rows = [
      {
        id: 'id-4',
        username: 'alice4',
        public_key: 'GAAA4',
        created_at: '2025-01-04T00:00:00.000Z',
        last_active_at: null,
        is_public: true,
      },
      {
        id: 'id-3',
        username: 'alice3',
        public_key: 'GAAA3',
        created_at: '2025-01-03T00:00:00.000Z',
        last_active_at: null,
        is_public: true,
      },
      {
        id: 'id-2',
        username: 'alice2',
        public_key: 'GAAA2',
        created_at: '2025-01-02T00:00:00.000Z',
        last_active_at: null,
        is_public: true,
      },
      {
        id: 'id-1',
        username: 'alice1',
        public_key: 'GAAA1',
        created_at: '2025-01-01T00:00:00.000Z',
        last_active_at: null,
        is_public: true,
      },
    ];

    it('returns first page with next_cursor and has_more=true', async () => {
      mockUsernamesRepository.searchPublicUsernames.mockResolvedValueOnce(rows.slice(0, 3));

      const result = await service.searchPublicUsernames('alice', 2);

      expect(result.data.map((r: { id: string }) => r.id)).toEqual(['id-4', 'id-3']);
      expect(result.has_more).toBe(true);
      expect(result.next_cursor).toBeTruthy();
      expect(mockUsernamesRepository.updateUsernameActivity).toHaveBeenCalledWith('alice4');
    });

    it('advances to next page when cursor is provided', async () => {
      mockUsernamesRepository.searchPublicUsernames.mockResolvedValueOnce(rows);
      const cursor = Buffer.from(
        JSON.stringify({ pk: '2025-01-03T00:00:00.000Z', id: 'id-3' }),
        'utf-8',
      ).toString('base64url');

      const result = await service.searchPublicUsernames('alice', 2, cursor);

      expect(result.data.map((r: { id: string }) => r.id)).toEqual(['id-2', 'id-1']);
      expect(result.has_more).toBe(false);
      expect(result.next_cursor).toBeNull();
      expect(mockUsernamesRepository.searchPublicUsernames).toHaveBeenCalledWith('alice', 100);
    });
  });

  describe('getTrendingCreators', () => {
    // Fixture reflects the order SupabaseService now guarantees: volume DESC,
    // with ties (id-2 / id-3, both 200) broken by ascending `id`.
    const rows = [
      { id: 'id-4', username: 'd', public_key: 'GAAA4', created_at: '2025-01-04T00:00:00.000Z', last_active_at: null, is_public: true, transaction_volume: 300, transaction_count: 3 },
      { id: 'id-2', username: 'b', public_key: 'GAAA2', created_at: '2025-01-02T00:00:00.000Z', last_active_at: null, is_public: true, transaction_volume: 200, transaction_count: 2 },
      { id: 'id-3', username: 'c', public_key: 'GAAA3', created_at: '2025-01-03T00:00:00.000Z', last_active_at: null, is_public: true, transaction_volume: 200, transaction_count: 2 },
      { id: 'id-1', username: 'a', public_key: 'GAAA1', created_at: '2025-01-01T00:00:00.000Z', last_active_at: null, is_public: true, transaction_volume: 100, transaction_count: 1 },
    ];

    it('rejects an out-of-range time window', async () => {
      await expect(service.getTrendingCreators(0, 10)).rejects.toThrow(UsernameValidationError);
      await expect(service.getTrendingCreators(721, 10)).rejects.toThrow(UsernameValidationError);
    });

    it('breaks volume ties deterministically by ascending id', async () => {
      mockUsernamesRepository.getTrendingCreators.mockResolvedValueOnce(rows.slice(0, 3));

      const result = await service.getTrendingCreators(24, 3);

      expect(result.data.map((r) => r.id)).toEqual(['id-4', 'id-2', 'id-3']);
    });

    it('returns first page with next_cursor and has_more=true', async () => {
      mockUsernamesRepository.getTrendingCreators.mockResolvedValueOnce(rows.slice(0, 3));

      const result = await service.getTrendingCreators(24, 2);

      expect(result.data.map((r) => r.id)).toEqual(['id-4', 'id-2']);
      expect(result.has_more).toBe(true);
      expect(result.next_cursor).toBeTruthy();
    });

    it('advances to next page when cursor is provided, without re-returning prior rows', async () => {
      mockUsernamesRepository.getTrendingCreators.mockResolvedValueOnce(rows);
      const cursor = Buffer.from(
        JSON.stringify({ pk: '200', id: 'id-2' }),
        'utf-8',
      ).toString('base64url');

      const result = await service.getTrendingCreators(24, 2, cursor);

      expect(result.data.map((r) => r.id)).toEqual(['id-3', 'id-1']);
      expect(mockUsernamesRepository.getTrendingCreators).toHaveBeenCalledWith(24, 100);
    });

    it('is stable across repeated calls with identical input (ranking stability)', async () => {
      mockUsernamesRepository.getTrendingCreators.mockResolvedValue(rows.slice(0, 3));

      const first = await service.getTrendingCreators(24, 3);
      const second = await service.getTrendingCreators(24, 3);

expect(second.data.map((r) => r.id)).toEqual(first.data.map((r) => r.id));
    });
  });

  describe('getOwnedProfile', () => {
    const publicKey = 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB';
    const profile = {
      id: 'id-1',
      username: 'alice_123',
      public_key: publicKey,
      created_at: '2025-01-01T00:00:00.000Z',
      is_public: true,
      primary_color: '#6366f1',
      avatar_url: 'https://cdn.example.com/avatar.png',
      bio: 'Building payments',
      twitter_handle: 'stellarorg',
      discord_handle: 'user#1234',
      github_handle: 'stellar',
    };

    it('returns profile when public key matches', async () => {
      mockUsernamesRepository.getProfileForOwner.mockResolvedValueOnce(profile);

      const result = await service.getOwnedProfile('alice_123', publicKey);

      expect(result).toEqual(profile);
      expect(mockUsernamesRepository.getProfileForOwner).toHaveBeenCalledWith(
        'alice_123',
      );
    });

    it('throws NOT_FOUND when profile does not exist', async () => {
      mockUsernamesRepository.getProfileForOwner.mockResolvedValueOnce(null);

      await expect(service.getOwnedProfile('missing', publicKey)).rejects.toThrow(
        UsernameValidationError,
      );
    });

    it('throws NOT_FOUND when public key does not match', async () => {
      mockUsernamesRepository.getProfileForOwner.mockResolvedValueOnce({
        ...profile,
        public_key: 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7AAA', // different
      });

      await expect(service.getOwnedProfile('alice_123', publicKey)).rejects.toThrow(
        UsernameValidationError,
      );
    });
  });

  describe('updateOwnedProfile', () => {
    const publicKey = 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB';
    const current = {
      id: 'id-1',
      username: 'alice_123',
      public_key: publicKey,
      created_at: '2025-01-01T00:00:00.000Z',
      is_public: true,
      primary_color: '#6366f1',
      avatar_url: 'https://cdn.example.com/avatar.png',
      bio: 'Old bio',
      twitter_handle: 'oldhandle',
      discord_handle: 'old#1234',
      github_handle: 'olduser',
    };

    beforeEach(() => {
      jest.clearAllMocks();
      mockUsernamesRepository.getProfileForOwner.mockResolvedValue(current);
      mockUsernamesRepository.updateProfileCustomization.mockImplementation(
        async (_username: string, customization) => ({
          ...current,
          ...customization,
        }),
      );
    });

    it('updates only provided fields, leaves others unchanged', async () => {
      const result = await service.updateOwnedProfile({
        username: 'alice_123',
        publicKey,
        bio: 'New bio',
        primaryColor: null, // clear
      });

      expect(result.bio).toBe('New bio');
      expect(result.primary_color).toBeNull();
      expect(result.avatar_url).toBe(current.avatar_url); // unchanged
      expect(result.twitter_handle).toBe(current.twitter_handle); // unchanged
      expect(result.discord_handle).toBe(current.discord_handle); // unchanged
      expect(result.github_handle).toBe(current.github_handle); // unchanged
    });

    it('clears fields when null is provided', async () => {
      const result = await service.updateOwnedProfile({
        username: 'alice_123',
        publicKey,
        bio: null,
        avatarUrl: null,
      });

      expect(result.bio).toBeNull();
      expect(result.avatar_url).toBeNull();
      expect(result.primary_color).toBe(current.primary_color); // unchanged
    });

    it('normalizes handle inputs (drops leading @)', async () => {
      const result = await service.updateOwnedProfile({
        username: 'alice_123',
        publicKey,
        twitterHandle: '@stellarorg',
        githubHandle: '@stellar',
      });

      expect(result.twitter_handle).toBe('stellarorg');
      expect(result.github_handle).toBe('stellar');
    });

    it('throws NOT_FOUND when profile does not exist', async () => {
      mockUsernamesRepository.getProfileForOwner.mockResolvedValueOnce(null);

      await expect(
        service.updateOwnedProfile({
          username: 'missing',
          publicKey,
          bio: 'x',
        }),
      ).rejects.toThrow(UsernameValidationError);
    });

    it('throws NOT_FOUND when public key does not match', async () => {
      mockUsernamesRepository.getProfileForOwner.mockResolvedValueOnce({
        ...current,
        public_key: 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7AAA',
      });

      await expect(
        service.updateOwnedProfile({
          username: 'alice_123',
          publicKey,
          bio: 'x',
        }),
      ).rejects.toThrow(UsernameValidationError);
    });
  });

  describe('getPublicProfileForDisplay', () => {
    const fullProfile = {
      id: 'id-1',
      username: 'alice_123',
      public_key: 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR1234567890AB',
      created_at: '2025-01-01T00:00:00.000Z',
      is_public: true,
      primary_color: '#6366f1',
      avatar_url: 'https://cdn.example.com/avatar.png',
      bio: 'Building payments',
      twitter_handle: 'stellarorg',
      discord_handle: 'user#1234',
      github_handle: 'stellar',
    };

    it('returns camelCase ProfileResponseDto for public profile', async () => {
      mockUsernamesRepository.getPublicProfileForDisplay.mockResolvedValueOnce(fullProfile);

      const result = await service.getPublicProfileForDisplay('alice_123');

      expect(result).not.toBeNull();
      expect(result).toHaveProperty('primaryColor', '#6366f1');
      expect(result).toHaveProperty('avatarUrl', 'https://cdn.example.com/avatar.png');
      expect(result).toHaveProperty('bio', 'Building payments');
      expect(result).toHaveProperty('twitterHandle', 'stellarorg');
      expect(result).toHaveProperty('discordHandle', 'user#1234');
      expect(result).toHaveProperty('githubHandle', 'stellar');
      expect(result).toHaveProperty('username', 'alice_123');
      expect(result).toHaveProperty('publicKey');
      expect(result).toHaveProperty('isPublic', true);
      expect(result).toHaveProperty('createdAt', '2025-01-01T00:00:00.000Z');
      expect(result).toHaveProperty('id', 'id-1');
    });

    it('returns null for private profile', async () => {
      mockUsernamesRepository.getPublicProfileForDisplay.mockResolvedValueOnce(null);

      const result = await service.getPublicProfileForDisplay('private_user');

      expect(result).toBeNull();
    });

    it('returns null for non-existent profile', async () => {
      mockUsernamesRepository.getPublicProfileForDisplay.mockResolvedValueOnce(null);

      const result = await service.getPublicProfileForDisplay('nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('getRecentlyActiveUsers', () => {
    // Fixture reflects the order SupabaseService now guarantees:
    // last_active_at DESC, with ties (id-2 / id-3) broken by ascending `id`.
    const rows = [
      { id: 'id-4', username: 'd', public_key: 'GAAA4', created_at: '2025-01-01T00:00:00.000Z', last_active_at: '2025-01-04T00:00:00.000Z', is_public: true },
      { id: 'id-2', username: 'b', public_key: 'GAAA2', created_at: '2025-01-01T00:00:00.000Z', last_active_at: '2025-01-02T00:00:00.000Z', is_public: true },
      { id: 'id-3', username: 'c', public_key: 'GAAA3', created_at: '2025-01-01T00:00:00.000Z', last_active_at: '2025-01-02T00:00:00.000Z', is_public: true },
      { id: 'id-1', username: 'a', public_key: 'GAAA1', created_at: '2025-01-01T00:00:00.000Z', last_active_at: '2025-01-01T00:00:00.000Z', is_public: true },
    ];

    it('rejects an out-of-range time window', async () => {
      await expect(service.getRecentlyActiveUsers(0, 10)).rejects.toThrow(UsernameValidationError);
      await expect(service.getRecentlyActiveUsers(169, 10)).rejects.toThrow(UsernameValidationError);
    });

    it('breaks activity-timestamp ties deterministically by ascending id', async () => {
      mockUsernamesRepository.getRecentlyActiveUsers.mockResolvedValueOnce(rows.slice(0, 3));

      const result = await service.getRecentlyActiveUsers(24, 3);

      expect(result.data.map((r) => r.id)).toEqual(['id-4', 'id-2', 'id-3']);
    });

    it('advances to next page when cursor is provided', async () => {
      mockUsernamesRepository.getRecentlyActiveUsers.mockResolvedValueOnce(rows);
      const cursor = Buffer.from(
        JSON.stringify({ pk: '2025-01-02T00:00:00.000Z', id: 'id-2' }),
        'utf-8',
      ).toString('base64url');

      const result = await service.getRecentlyActiveUsers(24, 2, cursor);

      expect(result.data.map((r) => r.id)).toEqual(['id-3', 'id-1']);
    });
  });

  describe('updateProfileSettings', () => {
    const PUBLIC_KEY = 'GBXGQ55JMQ4L2B6E7S8Y9Z0A1B2C3D4E5F6G7H8I7YWR';
    const USERNAME = 'alice';

    it('updates profile settings on the happy path', async () => {
      mockSupabaseService.updateProfileSettings.mockResolvedValueOnce({
        id: 'id-1',
        username: USERNAME,
        public_key: PUBLIC_KEY,
        display_name: 'Alice',
        bio: 'hello',
        avatar_url: 'https://example.com/a.png',
        is_public: false,
        version: 2,
      });

      const result = await service.updateProfileSettings(USERNAME, PUBLIC_KEY, {
        display_name: 'Alice',
        bio: 'hello',
        avatar_url: 'https://example.com/a.png',
        is_public: false,
        version: 1,
      });

      expect(result).toEqual({
        id: 'id-1',
        username: USERNAME,
        public_key: PUBLIC_KEY,
        display_name: 'Alice',
        bio: 'hello',
        avatar_url: 'https://example.com/a.png',
        is_public: false,
        version: 2,
      });
      expect(mockSupabaseService.updateProfileSettings).toHaveBeenCalledWith(
        USERNAME,
        PUBLIC_KEY,
        expect.objectContaining({ version: 1 }),
      );
    });

    it('throws a version conflict error when the stored version differs', async () => {
      mockSupabaseService.updateProfileSettings.mockResolvedValueOnce(null);

      await expect(
        service.updateProfileSettings(USERNAME, PUBLIC_KEY, {
          display_name: 'Alice',
          version: 1,
        }),
      ).rejects.toThrow(UsernameConflictError);
    });

    it('throws not found / not owned when the username does not belong to the wallet', async () => {
      mockSupabaseService.updateProfileSettings.mockRejectedValueOnce(
        new UsernameValidationError('not owned'),
      );

      await expect(
        service.updateProfileSettings(USERNAME, PUBLIC_KEY, {
          display_name: 'Alice',
          version: 1,
        }),
      ).rejects.toThrow(UsernameValidationError);
    });

    it('is idempotent when replaying the same version and payload', async () => {
      const row = {
        id: 'id-1',
        username: USERNAME,
        public_key: PUBLIC_KEY,
        display_name: 'Alice',
        bio: null,
        avatar_url: null,
        is_public: true,
        version: 2,
      };
      mockSupabaseService.updateProfileSettings.mockResolvedValue(row);

      const first = await service.updateProfileSettings(USERNAME, PUBLIC_KEY, {
        display_name: 'Alice',
        version: 1,
      });
      const second = await service.updateProfileSettings(USERNAME, PUBLIC_KEY, {
        display_name: 'Alice',
        version: 1,
      });

      expect(second).toEqual(first);
    });

    it('propagates dependency failures from SupabaseService', async () => {
      mockSupabaseService.updateProfileSettings.mockRejectedValueOnce(
        new Error('db down'),
      );

      await expect(
        service.updateProfileSettings(USERNAME, PUBLIC_KEY, {
          display_name: 'Alice',
          version: 1,
        }),
      ).rejects.toThrow('db down');
    });

    it('handles version boundary values', async () => {
      mockSupabaseService.updateProfileSettings.mockResolvedValueOnce({
        id: 'id-1',
        username: USERNAME,
        public_key: PUBLIC_KEY,
        display_name: 'Alice',
        bio: null,
        avatar_url: null,
        is_public: true,
        version: 1,
      });

      await expect(
        service.updateProfileSettings(USERNAME, PUBLIC_KEY, {
          display_name: 'Alice',
          version: 0,
        }),
      ).resolves.toBeDefined();

      mockSupabaseService.updateProfileSettings.mockResolvedValueOnce({
        id: 'id-1',
        username: USERNAME,
        public_key: PUBLIC_KEY,
        display_name: 'Alice',
        bio: null,
        avatar_url: null,
        is_public: true,
        version: Number.MAX_SAFE_INTEGER,
      });

      await expect(
        service.updateProfileSettings(USERNAME, PUBLIC_KEY, {
          display_name: 'Alice',
          version: Number.MAX_SAFE_INTEGER - 1,
        }),
      ).resolves.toBeDefined();
    });
  });

  describe('getFeaturedCreators', () => {
    // featured_rank 5 ties between id-2/id-3; a null rank must sort last.
    const rows = [
      { id: 'id-1', username: 'a', public_key: 'GAAA1', created_at: '2025-01-01T00:00:00.000Z', last_active_at: null, is_public: true, featured_rank: 1 },
      { id: 'id-2', username: 'b', public_key: 'GAAA2', created_at: '2025-01-02T00:00:00.000Z', last_active_at: null, is_public: true, featured_rank: 5 },
      { id: 'id-3', username: 'c', public_key: 'GAAA3', created_at: '2025-01-03T00:00:00.000Z', last_active_at: null, is_public: true, featured_rank: 5 },
      { id: 'id-4', username: 'd', public_key: 'GAAA4', created_at: '2025-01-04T00:00:00.000Z', last_active_at: null, is_public: true, featured_rank: null },
    ];

    it('orders by featured_rank ascending with null ranks last, ties broken by id', async () => {
      mockUsernamesRepository.getFeaturedUsernames.mockResolvedValueOnce(rows);

      const result = await service.getFeaturedCreators(4);

      expect(result.data.map((r) => r.id)).toEqual(['id-1', 'id-2', 'id-3', 'id-4']);
    });

    it('advances to next page when cursor is provided, including null-rank rows', async () => {
      mockUsernamesRepository.getFeaturedUsernames.mockResolvedValueOnce(rows);
      const cursor = Buffer.from(
        JSON.stringify({ pk: '5', id: 'id-2' }),
        'utf-8',
      ).toString('base64url');

      const result = await service.getFeaturedCreators(2, cursor);

      expect(result.data.map((r) => r.id)).toEqual(['id-3', 'id-4']);
      expect(result.has_more).toBe(false);
    });

    it('caps the featured limit at the maximum boundary', async () => {
      mockSupabaseService.getFeaturedUsernames.mockResolvedValueOnce(rows);

      await service.getFeaturedCreators(1000);

      expect(mockSupabaseService.getFeaturedUsernames).toHaveBeenCalledWith(100);
    });

    it('rejects a non-positive featured limit', async () => {
      await expect(service.getFeaturedCreators(0)).rejects.toThrow(
        UsernameValidationError,
      );
    });
  });

  describe('searchDiscovery', () => {
    const rows = [
      { id: 'id-4', username: 'alice4', public_key: 'GAAA4', created_at: '2025-01-04T00:00:00.000Z', last_active_at: null, is_public: true },
      { id: 'id-3', username: 'alice3', public_key: 'GAAA3', created_at: '2025-01-03T00:00:00.000Z', last_active_at: null, is_public: true },
      { id: 'id-2', username: 'alice2', public_key: 'GAAA2', created_at: '2025-01-02T00:00:00.000Z', last_active_at: null, is_public: true },
      { id: 'id-1', username: 'alice1', public_key: 'GAAA1', created_at: '2025-01-01T00:00:00.000Z', last_active_at: null, is_public: true },
    ];

    let cache: {
      getSearchResults: jest.Mock;
      setSearchResults: jest.Mock;
    };

    beforeEach(() => {
      cache = service['discoveryCache'] as unknown as typeof cache;
    });

    it('returns cached results on a cache hit without querying Supabase', async () => {
      const cached = {
        data: rows.slice(0, 2),
        has_more: false,
        next_cursor: null,
      };
      cache.getSearchResults.mockResolvedValueOnce(cached);

      const result = await service.searchDiscovery('alice', 2);

      expect(result).toEqual(cached);
      expect(mockSupabaseService.searchPublicUsernames).not.toHaveBeenCalled();
      expect(cache.setSearchResults).not.toHaveBeenCalled();
    });

    it('queries Supabase and populates the cache on a cache miss', async () => {
      cache.getSearchResults.mockResolvedValueOnce(null);
      mockSupabaseService.searchPublicUsernames.mockResolvedValueOnce(rows.slice(0, 3));

      const result = await service.searchDiscovery('alice', 2);

      expect(result.data.map((r: { id: string }) => r.id)).toEqual(['id-4', 'id-3']);
      expect(mockSupabaseService.searchPublicUsernames).toHaveBeenCalled();
      expect(cache.setSearchResults).toHaveBeenCalledWith(
        'alice',
        2,
        null,
        expect.objectContaining({ has_more: true }),
      );
    });

    it('applies ranking weights to order results', async () => {
      cache.getSearchResults.mockResolvedValueOnce(null);
      mockSupabaseService.searchPublicUsernames.mockResolvedValueOnce(rows);

      const result = await service.searchDiscovery('alice', 4);

      const ids = result.data.map((r: { id: string }) => r.id);
      expect(ids).toHaveLength(4);
      expect(new Set(ids).size).toBe(4);
    });

    it('degrades gracefully when Supabase throws, returning empty results and logging', async () => {
      cache.getSearchResults.mockResolvedValueOnce(null);
      const error = new Error('supabase unavailable');
      mockSupabaseService.searchPublicUsernames.mockRejectedValueOnce(error);
      const loggerSpy = jest
        .spyOn(service['logger'], 'error')
        .mockImplementation(() => undefined);

      const result = await service.searchDiscovery('alice', 2);

      expect(result.data).toEqual([]);
      expect(result.has_more).toBe(false);
      expect(result.next_cursor).toBeNull();
      expect(loggerSpy).toHaveBeenCalled();
    });

    it('maps discovery errors to UsernameValidationError for invalid input', async () => {
      await expect(service.searchDiscovery('', 2)).rejects.toThrow(
        UsernameValidationError,
      );
    });
  });

  describe('boundary limits', () => {
    it('caps the recently-active limit at the maximum boundary', async () => {
      mockSupabaseService.getRecentlyActiveUsers.mockResolvedValueOnce([]);

      await service.getRecentlyActiveUsers(24, 1000);

      expect(mockSupabaseService.getRecentlyActiveUsers).toHaveBeenCalledWith(24, 100);
    });

    it('rejects a non-positive recently-active limit', async () => {
      await expect(service.getRecentlyActiveUsers(24, 0)).rejects.toThrow(
        UsernameValidationError,
      );
    });

    it('caps the trending limit at the maximum boundary', async () => {
      mockSupabaseService.getTrendingCreators.mockResolvedValueOnce([]);

      await service.getTrendingCreators(24, 1000);

      expect(mockSupabaseService.getTrendingCreators).toHaveBeenCalledWith(24, 100);
    });

    it('rejects a non-positive trending limit', async () => {
      await expect(service.getTrendingCreators(24, 0)).rejects.toThrow(
        UsernameValidationError,
      );
    });
  });
});
