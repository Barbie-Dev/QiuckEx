import { Test, TestingModule } from '@nestjs/testing';
import { UsernamesService } from './usernames.service';
import { SupabaseService } from '../supabase/supabase.service';
import { AppConfigService } from '../config';
import { DiscoveryCacheService } from './cache/discovery-cache.service';
import { ProfileSettingsDto } from '../dto/username/profile-settings.dto';

/**
 * Issue #741 (INV-21): profile updates must be atomic on `profile_version`.
 *
 * The in-memory store below mirrors the conditional UPDATE used by
 * `SupabaseService.updateProfileSettings` (`... WHERE profile_version = $2`).
 * The check and the write happen in one synchronous step, as they do inside a
 * single Postgres UPDATE, so racing callers that read the same version cannot
 * both win.
 */

const PUBLIC_KEY = 'G' + 'A'.repeat(55);
const USERNAME = 'alice';

function createStore(initialVersion: number) {
  const row = {
    username: USERNAME,
    public_key: PUBLIC_KEY,
    profile_primary_color: '#6366f1',
    avatar_url: null as string | null,
    bio: '',
    twitter_handle: '',
    discord_handle: '',
    github_handle: '',
    profile_version: initialVersion,
  };

  return {
    row,
    supabase: {
      listUsernamesByPublicKey: jest.fn(async () => [
        { id: '1', username: USERNAME, public_key: PUBLIC_KEY, created_at: '' },
      ]),
      getProfileSettings: jest.fn(async () => [{ ...row }]),
      updateProfileSettings: jest.fn(
        async (
          publicKey: string,
          username: string,
          expectedVersion: number,
          profile: Record<string, unknown>,
        ) => {
          if (
            row.public_key !== publicKey ||
            row.username !== username ||
            row.profile_version !== expectedVersion
          ) {
            return { status: 'conflict' as const, currentVersion: row.profile_version };
          }
          Object.assign(row, profile, { profile_version: expectedVersion + 1 });
          return { status: 'updated' as const, profile: { ...row } };
        },
      ),
    },
  };
}

function payload(version: number): ProfileSettingsDto {
  return {
    username: USERNAME,
    publicKey: PUBLIC_KEY,
    version,
    primaryColor: '#111111',
    avatarUrl: null,
    bio: 'hello',
    twitterHandle: '',
    discordHandle: '',
    githubHandle: '',
  } as ProfileSettingsDto;
}

describe('UsernamesService profile version monotonicity (INV-21)', () => {
  async function buildService(supabase: unknown): Promise<UsernamesService> {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsernamesService,
        { provide: SupabaseService, useValue: supabase },
        {
          provide: AppConfigService,
          useValue: { get maxUsernamesPerWallet(): number | undefined { return undefined; } },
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

    return module.get(UsernamesService);
  }

  it('lets exactly one of two simultaneous same-version updates win', async () => {
    const { supabase, row } = createStore(1);
    const service = await buildService(supabase);

    const results = await Promise.all([
      service.updateProfileSettings(payload(1)),
      service.updateProfileSettings(payload(1)),
    ]);

    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual(['conflict', 'updated']);
    expect(row.profile_version).toBe(2);
  });

  it('reports the authoritative version to the losing writer', async () => {
    const { supabase } = createStore(1);
    const service = await buildService(supabase);

    const results = await Promise.all([
      service.updateProfileSettings(payload(1)),
      service.updateProfileSettings(payload(1)),
    ]);

    const loser = results.find((r) => r.status === 'conflict');
    expect(loser).toEqual({ status: 'conflict', currentVersion: 2 });
  });

  it('allows exactly one winner out of many concurrent writers', async () => {
    const { supabase, row } = createStore(1);
    const service = await buildService(supabase);

    const results = await Promise.all(
      Array.from({ length: 10 }, () => service.updateProfileSettings(payload(1))),
    );

    expect(results.filter((r) => r.status === 'updated')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'conflict')).toHaveLength(9);
    expect(row.profile_version).toBe(2);
  });

  it('increments the stored version by exactly +1 per accepted edit', async () => {
    const { supabase, row } = createStore(1);
    const service = await buildService(supabase);

    await service.updateProfileSettings(payload(1));
    await service.updateProfileSettings(payload(2));
    await service.updateProfileSettings(payload(3));

    expect(row.profile_version).toBe(4);
  });
});
