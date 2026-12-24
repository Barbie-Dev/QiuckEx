import { HttpException } from '@nestjs/common';

import {
  CascadeStep,
  DeletionCascadeDriver,
  DeletionExecutorService,
  InMemoryDeletionCascadeDriver,
  UnconfiguredDeletionCascadeDriver,
  DELETION_CASCADE,
} from './deletion-executor.service';
import {
  DeletionRequestRecord,
  DeletionRequestRepository,
  InMemoryDeletionRequestRepository,
} from './deletion-request.service';

const CREATED = Date.parse('2026-01-01T00:00:00.000Z');
const COOLING_OFF_END = CREATED + 7 * 24 * 60 * 60 * 1000;

function makeRequest(overrides: Partial<DeletionRequestRecord> = {}): DeletionRequestRecord {
  const createdAt = new Date(CREATED).toISOString();
  return {
    id: 'req-1',
    idempotencyKey: 'deletion:challenge-1',
    subjectHash: 'subject-hash-1',
    subjectKind: 'public_key',
    status: 'pending',
    coolingOffEndsAt: new Date(COOLING_OFF_END).toISOString(),
    executeBy: new Date(CREATED + 30 * 24 * 60 * 60 * 1000).toISOString(),
    payloadFingerprint: 'fp',
    outcomes: [],
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function build(driver: DeletionCascadeDriver, request: DeletionRequestRecord) {
  const repository = new InMemoryDeletionRequestRepository() as DeletionRequestRepository;
  const metrics = {
    recordDeletionRequest: jest.fn(),
    observeDeletionRequestPhase: jest.fn(),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new DeletionExecutorService(repository, driver, metrics as any, audit as any);
  return { service, repository, metrics, audit };
}

describe('DeletionExecutorService', () => {
  it('rejects execution while the cooling-off window is open', async () => {
    const request = makeRequest();
    const { service, repository } = build(new InMemoryDeletionCascadeDriver(), request);
    await repository.saveRequest(request);

    await expect(
      service.execute({ requestId: request.id, actor: 'api-key:1', now: COOLING_OFF_END - 1 }),
    ).rejects.toBeInstanceOf(HttpException);

    expect((await repository.findById(request.id))?.status).toBe('pending');
  });

  it('runs every cascade step in order and completes the request', async () => {
    const request = makeRequest();
    const { service, repository, audit } = build(new InMemoryDeletionCascadeDriver(), request);
    await repository.saveRequest(request);

    const result = await service.execute({
      requestId: request.id,
      actor: 'api-key:1',
      now: COOLING_OFF_END + 1,
    });

    expect(result.status).toBe('completed');
    expect(result.idempotent).toBe(false);
    expect(result.steps.map((step) => step.table)).toEqual(DELETION_CASCADE.map((step) => step.table));
    expect(result.steps.every((step) => step.affected === 1)).toBe(true);
    expect((await repository.findById(request.id))?.status).toBe('completed');
    expect(audit.log).toHaveBeenCalledWith(
      'api-key:1',
      'privacy.deletion_request.executed',
      request.id,
      expect.anything(),
      undefined,
    );
  });

  it('never includes financial tables in the cascade', () => {
    const tables = DELETION_CASCADE.map((step) => step.table);
    for (const financial of ['receipts', 'refunds', 'reconciliation']) {
      expect(tables).not.toContain(financial);
    }
  });

  it('returns the stored result when a completed request is executed again', async () => {
    const request = makeRequest({ status: 'completed', completedAt: new Date(COOLING_OFF_END).toISOString() });
    const { service, repository } = build(new InMemoryDeletionCascadeDriver(), request);
    await repository.saveRequest(request);

    const result = await service.execute({ requestId: request.id, actor: 'api-key:1', now: COOLING_OFF_END + 1 });

    expect(result).toEqual({ requestId: request.id, status: 'completed', steps: [], idempotent: true });
  });

  it('leaves the request executing when a step fails, and a retry completes it', async () => {
    const request = makeRequest();
    const inner = new InMemoryDeletionCascadeDriver();
    let failNext = true;
    const flaky: DeletionCascadeDriver = {
      async applyStep(step: CascadeStep, subjectHash: string) {
        if (failNext && step.table === 'contacts') {
          failNext = false;
          throw new Error('db unavailable');
        }
        return inner.applyStep(step, subjectHash);
      },
    };
    const { service, repository } = build(flaky, request);
    await repository.saveRequest(request);

    await expect(
      service.execute({ requestId: request.id, actor: 'api-key:1', now: COOLING_OFF_END + 1 }),
    ).rejects.toBeInstanceOf(HttpException);
    const afterFailure = await repository.findById(request.id);
    expect(afterFailure?.status).toBe('executing');
    expect(afterFailure?.lastError).toBe('db unavailable');

    const retry = await service.execute({ requestId: request.id, actor: 'api-key:1', now: COOLING_OFF_END + 2 });
    expect(retry.status).toBe('completed');
  });

  it('fails closed with the default driver and never marks the request completed', async () => {
    const request = makeRequest();
    const { service, repository } = build(new UnconfiguredDeletionCascadeDriver(), request);
    await repository.saveRequest(request);

    await expect(
      service.execute({ requestId: request.id, actor: 'api-key:1', now: COOLING_OFF_END + 1 }),
    ).rejects.toBeInstanceOf(HttpException);
    expect((await repository.findById(request.id))?.status).toBe('executing');
  });
});
