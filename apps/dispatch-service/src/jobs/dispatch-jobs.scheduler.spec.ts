/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- spec mock'lari */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { DispatchBackgroundService } from './dispatch-background.service';
import type { DispatchRuntimeService } from './dispatch-runtime.service';
import { DispatchJobsScheduler } from './dispatch-jobs.scheduler';

/**
 * Elchi Tezkor (BE-03 PR-C) — fon ishlari jadvali: env bayroqlari,
 * Toshkent vaqti, bitta ishchi (qulf olinmasa — o'tkaziladi), shu replikada
 * ustma-ust yurish yo'q, xato — log + xato yurak urishi.
 */
describe('BE-03 PR-C — DispatchJobsScheduler', () => {
  const background = {
    gpsSilence: jest.fn(async () => ({ offline: 1, alerted: 0 })),
    ackOverdue: jest.fn(async () => ({ escalated: 2 })),
    autoBreak: jest.fn(async () => ({ started: 0, ended: 0 })),
    dayEnd: jest.fn(async () => ({ due: false, closed: 0 })),
  };
  const runtime = {
    runExclusive: jest.fn(async (_job: string, fn: () => Promise<unknown>) => ({
      ran: true as const,
      result: await fn(),
    })),
    heartbeat: jest.fn(async () => undefined),
  };
  const registry = { addCronJob: jest.fn() };
  const make = (env: Record<string, string | undefined>) =>
    new DispatchJobsScheduler(
      background as unknown as DispatchBackgroundService,
      runtime as unknown as DispatchRuntimeService,
      registry as unknown as SchedulerRegistry,
      { get: (key: string) => env[key] } as unknown as ConfigService,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  it('⭐ env: NODE_ENV=test / DISPATCH_JOBS=off — hammasi o‘chiq; bitta ish o‘chirilishi mumkin', () => {
    expect(make({ NODE_ENV: 'test' }).enabledJobs()).toEqual([]);
    expect(
      make({ NODE_ENV: 'production', DISPATCH_JOBS: 'off' }).enabledJobs(),
    ).toEqual([]);
    expect(make({ NODE_ENV: 'production' }).enabledJobs()).toEqual([
      'j02',
      'j06',
      'j07',
      'j08',
    ]);
    expect(
      make({ NODE_ENV: 'production', DISPATCH_J07: 'OFF' }).enabledJobs(),
    ).toEqual(['j02', 'j06', 'j08']);
  });

  it('⭐ ishga tushishda — faqat yoqilganlar, Toshkent vaqti bilan cron', () => {
    const scheduler = make({ NODE_ENV: 'production', DISPATCH_J02: 'off' });
    scheduler.onApplicationBootstrap();
    try {
      expect(registry.addCronJob.mock.calls.map((call) => call[0])).toEqual([
        'dispatch.j06',
        'dispatch.j07',
        'dispatch.j08',
      ]);
      const cron = registry.addCronJob.mock.calls[0][1] as {
        cronTime: { timeZone?: string; source?: unknown };
      };
      expect(cron.cronTime).toMatchObject({
        timeZone: 'Asia/Tashkent',
        source: '*/10 * * * * *',
      });
    } finally {
      scheduler.onModuleDestroy();
    }
  });

  it('⭐ yurish: qulf ichida, yurak urishi (o‘zgargan qatorlar); boshqa replikada — o‘tkaziladi', async () => {
    const scheduler = make({ NODE_ENV: 'production' });
    expect(await scheduler.run('j06')).toEqual({ escalated: 2 });
    expect(runtime.runExclusive).toHaveBeenCalledWith(
      'j06',
      expect.any(Function),
    );
    expect(runtime.heartbeat).toHaveBeenCalledWith('j06', {
      startedAt: expect.any(Date),
      processed: 2,
    });

    runtime.runExclusive.mockResolvedValueOnce({ ran: false } as never);
    expect(await scheduler.run('j02')).toBeNull();
    expect(background.gpsSilence).not.toHaveBeenCalled();
    expect(runtime.heartbeat).toHaveBeenCalledTimes(1);
  });

  it('shu replikada oldingi yurish tugamagan — yangisi o‘tkaziladi', async () => {
    let release!: () => void;
    background.dayEnd.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ due: true, closed: 1 });
        }),
    );
    const scheduler = make({ NODE_ENV: 'production' });
    const first = scheduler.run('j08');
    await Promise.resolve();
    await Promise.resolve();
    expect(await scheduler.run('j08')).toBeNull();
    release();
    expect(await first).toEqual({ due: true, closed: 1 });
    expect(background.dayEnd).toHaveBeenCalledTimes(1);
  });

  it('xato — null, xato yurak urishi; keyingi yurish ishlaydi', async () => {
    background.autoBreak.mockRejectedValueOnce(new Error('db down'));
    const scheduler = make({ NODE_ENV: 'production' });
    expect(await scheduler.run('j07')).toBeNull();
    expect(runtime.heartbeat).toHaveBeenCalledWith('j07', {
      startedAt: expect.any(Date),
      error: 'db down',
    });
    expect(await scheduler.run('j07')).toEqual({ started: 0, ended: 0 });
  });
});
