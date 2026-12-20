import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import { QuoteService } from './quote.service';
import { MetricsService } from '../metrics/metrics.service';

describe('QuoteService', () => {
  let service: QuoteService;
  let httpService: { get: jest.Mock };
  let metricsService: { increment: jest.Mock };

  const horizonUrl = 'https://horizon-testnet.stellar.org';

  const sourceAccount = (balances: any[], subentryCount = 0) => ({
    data: {
      id: 'GSOURCE',
      account_id: 'GSOURCE',
      subentry_count: subentryCount,
      balances,
    },
  });

  const destinationAccount = (balances: any[]) => ({
    data: {
      id: 'GDEST',
      account_id: 'GDEST',
      subentry_count: 0,
      balances,
    },
  });

  const pathsResponse = (records: any[]) => ({
    data: { _embedded: { records } },
  });

  beforeEach(async () => {
    httpService = { get: jest.fn() };
    metricsService = { increment: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QuoteService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'STELLAR_HORIZON_URL') return horizonUrl;
              return undefined;
            }),
          },
        },
        { provide: HttpService, useValue: httpService },
        { provide: MetricsService, useValue: metricsService },
      ],
    }).compile();

    service = module.get<QuoteService>(QuoteService);
  });

  describe('preflight', () => {
    const baseDto = {
      sourceAccount: 'GSOURCE',
      destinationAccount: 'GDEST',
      sourceAsset: { code: 'XLM', issuer: undefined },
      destinationAsset: { code: 'USDC', issuer: 'GISSUER' },
      amount: '100',
      preflight: true,
    } as any;

    it('returns feasible true when source has sufficient XLM reserve and destination trustline is valid', async () => {
      httpService.get.mockImplementation((url: string) => {
        if (url.includes('/accounts/GSOURCE')) {
          return of(sourceAccount([{ asset_type: 'native', balance: '1000.0000000' }]));
        }
        if (url.includes('/accounts/GDEST')) {
          return of(
            destinationAccount([
              {
                asset_type: 'credit_alphanum4',
                asset_code: 'USDC',
                asset_issuer: 'GISSUER',
                balance: '0.0000000',
                limit: '1000000.0000000',
                is_authorized: true,
              },
            ]),
          );
        }
        if (url.includes('/paths')) {
          return of(pathsResponse([{ source_amount: '100.0000000' }]));
        }
        return of({ data: {} });
      });

      const result = await service.getQuote(baseDto);

      expect(result.preflight).toEqual({ feasible: true });
      expect(metricsService.increment).toHaveBeenCalledWith('quote_preflight_total', {
        result: 'feasible',
        reason: 'OK',
      });
    });

    it('returns INSUFFICIENT_BALANCE when native XLM balance does not cover base reserve plus subentries', async () => {
      // Base reserve 0.5 XLM * 2 + 1 subentry * 0.5 = 1.5 XLM required; balance is 1.0
      httpService.get.mockImplementation((url: string) => {
        if (url.includes('/accounts/GSOURCE')) {
          return of(sourceAccount([{ asset_type: 'native', balance: '1.0000000' }], 1));
        }
        if (url.includes('/accounts/GDEST')) {
          return of(
            destinationAccount([
              {
                asset_type: 'credit_alphanum4',
                asset_code: 'USDC',
                asset_issuer: 'GISSUER',
                balance: '0.0000000',
                limit: '1000000.0000000',
                is_authorized: true,
              },
            ]),
          );
        }
        return of({ data: {} });
      });

      const result = await service.getQuote(baseDto);

      expect(result.preflight).toEqual({
        feasible: false,
        reason: 'INSUFFICIENT_BALANCE',
      });
      expect(metricsService.increment).toHaveBeenCalledWith('quote_preflight_total', {
        result: 'infeasible',
        reason: 'INSUFFICIENT_BALANCE',
      });
    });

    it('returns MISSING_DESTINATION_TRUSTLINE when destination lacks the asset trustline', async () => {
      httpService.get.mockImplementation((url: string) => {
        if (url.includes('/accounts/GSOURCE')) {
          return of(sourceAccount([{ asset_type: 'native', balance: '1000.0000000' }]));
        }
        if (url.includes('/accounts/GDEST')) {
          return of(destinationAccount([{ asset_type: 'native', balance: '10.0000000' }]));
        }
        return of({ data: {} });
      });

      const result = await service.getQuote(baseDto);

      expect(result.preflight).toEqual({
        feasible: false,
        reason: 'MISSING_DESTINATION_TRUSTLINE',
      });
    });

    it('returns MISSING_DESTINATION_TRUSTLINE when trustline is not authorized', async () => {
      httpService.get.mockImplementation((url: string) => {
        if (url.includes('/accounts/GSOURCE')) {
          return of(sourceAccount([{ asset_type: 'native', balance: '1000.0000000' }]));
        }
        if (url.includes('/accounts/GDEST')) {
          return of(
            destinationAccount([
              {
                asset_type: 'credit_alphanum4',
                asset_code: 'USDC',
                asset_issuer: 'GISSUER',
                balance: '0.0000000',
                limit: '1000000.0000000',
                is_authorized: false,
              },
            ]),
          );
        }
        return of({ data: {} });
      });

      const result = await service.getQuote(baseDto);

      expect(result.preflight).toEqual({
        feasible: false,
        reason: 'MISSING_DESTINATION_TRUSTLINE',
      });
    });

    it('returns TRUSTLINE_LIMIT_EXCEEDED when destination balance plus amount exceeds limit', async () => {
      httpService.get.mockImplementation((url: string) => {
        if (url.includes('/accounts/GSOURCE')) {
          return of(sourceAccount([{ asset_type: 'native', balance: '1000.0000000' }]));
        }
        if (url.includes('/accounts/GDEST')) {
          return of(
            destinationAccount([
              {
                asset_type: 'credit_alphanum4',
                asset_code: 'USDC',
                asset_issuer: 'GISSUER',
                balance: '999.5000000',
                limit: '1000.0000000',
                is_authorized: true,
              },
            ]),
          );
        }
        return of({ data: {} });
      });

      const result = await service.getQuote(baseDto);

      expect(result.preflight).toEqual({
        feasible: false,
        reason: 'TRUSTLINE_LIMIT_EXCEEDED',
      });
    });

    it('returns NO_LIQUID_PATH when Horizon returns no paths', async () => {
      httpService.get.mockImplementation((url: string) => {
        if (url.includes('/accounts/GSOURCE')) {
          return of(sourceAccount([{ asset_type: 'native', balance: '1000.0000000' }]));
        }
        if (url.includes('/accounts/GDEST')) {
          return of(
            destinationAccount([
              {
                asset_type: 'credit_alphanum4',
                asset_code: 'USDC',
                asset_issuer: 'GISSUER',
                balance: '0.0000000',
                limit: '1000000.0000000',
                is_authorized: true,
              },
            ]),
          );
        }
        if (url.includes('/paths')) {
          return of(pathsResponse([]));
        }
        return of({ data: {} });
      });

      const result = await service.getQuote(baseDto);

      expect(result.preflight).toEqual({
        feasible: false,
        reason: 'NO_LIQUID_PATH',
      });
    });

    it('returns ACCOUNT_NOT_FOUND when source account does not exist', async () => {
      httpService.get.mockImplementation((url: string) => {
        if (url.includes('/accounts/GSOURCE')) {
          return throwError(() => ({ response: { status: 404 } }));
        }
        return of({ data: {} });
      });

      const result = await service.getQuote(baseDto);

      expect(result.preflight).toEqual({
        feasible: false,
        reason: 'ACCOUNT_NOT_FOUND',
      });
    });
  });

  describe('quote store and path cache (Redis-backed with in-memory fallback)', () => {
    const quoteDto = {
      sourceAccount: 'GSOURCE',
      destinationAccount: 'GDEST',
      sourceAsset: { code: 'XLM', issuer: undefined },
      destinationAsset: { code: 'USDC', issuer: 'GISSUER' },
      amount: '100',
    } as any;

    const mockHorizon = () => {
      httpService.get.mockImplementation((url: string) => {
        if (url.includes('/accounts/GSOURCE')) {
          return of(sourceAccount([{ asset_type: 'native', balance: '1000.0000000' }]));
        }
        if (url.includes('/accounts/GDEST')) {
          return of(
            destinationAccount([
              {
                asset_type: 'credit_alphanum4',
                asset_code: 'USDC',
                asset_issuer: 'GISSUER',
                balance: '0.0000000',
                limit: '1000000.0000000',
                is_authorized: true,
              },
            ]),
          );
        }
        if (url.includes('/paths')) {
          return of(pathsResponse([{ source_amount: '100.0000000' }]));
        }
        return of({ data: {} });
      });
    };

    it('retrieves a quote created on another service instance sharing the same store', async () => {
      mockHorizon();
      const created = await service.getQuote(quoteDto);

      // Simulate a second replica backed by the same shared store.
      const secondModule: TestingModule = await Test.createTestingModule({
        providers: [
          QuoteService,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => {
                if (key === 'STELLAR_HORIZON_URL') return horizonUrl;
                return undefined;
              }),
            },
          },
          { provide: HttpService, useValue: httpService },
          { provide: MetricsService, useValue: metricsService },
        ],
      }).compile();
      const secondService = secondModule.get<QuoteService>(QuoteService);

      // Share the underlying store between instances (in-memory fallback in tests).
      (secondService as any).store = (service as any).store;

      const fetched = await secondService.getQuoteById(created.quoteId);
      expect(fetched.quoteId).toEqual(created.quoteId);
    });

    it('returns deterministic 410 QUOTE_EXPIRED for expired quotes', async () => {
      mockHorizon();
      const created = await service.getQuote(quoteDto);

      // Force the stored quote to be expired.
      const store = (service as any).store;
      const entry = store instanceof Map ? store.get(created.quoteId) : undefined;
      if (entry) {
        entry.expiresAt = new Date(Date.now() - 1000).toISOString();
      } else {
        // Redis-backed store: overwrite with an already-expired payload.
        await (service as any).setQuote?.(created.quoteId, {
          ...created,
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        });
      }

      await expect(service.getQuoteById(created.quoteId)).rejects.toMatchObject({
        status: 410,
        response: expect.objectContaining({ code: 'QUOTE_EXPIRED' }),
      });
    });

    it('handles concurrent quote creation without collisions', async () => {
      mockHorizon();
      const results = await Promise.all(
        Array.from({ length: 10 }, () => service.getQuote(quoteDto)),
      );
      const ids = new Set(results.map((r) => r.quoteId));
      expect(ids.size).toBe(results.length);
    });
  });
});
