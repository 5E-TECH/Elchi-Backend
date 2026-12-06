import { DispatchSweepScheduler } from './dispatch-sweep.scheduler';
import type { IntegrationServiceService } from '../integration-service.service';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { ConfigService } from '@nestjs/config';

/**
 * 2-xil navbat tekshiruvi cron haydovchisi. Tekshiruvning o'zi
 * `dispatch-gaps.spec.ts` (`sweepCarrierDispatch`) da. Bu yerda: env bilan
 * o'chadi (sukut yoqiq), sozlama chegaralari, ustma-ust tick va xato yutilishi.
 */
describe('DispatchSweepScheduler', () => {
  const instances: DispatchSweepScheduler[] = [];
  let sweep: jest.Mock;
  let addCronJob: jest.Mock;

  afterEach(async () => {
    while (instances.length > 0) {
      await instances
        .pop()!
        .onModuleDestroy()
        .catch(() => undefined);
    }
  });

  function build(env: Record<string, unknown> = {}) {
    sweep = jest
      .fn()
      .mockResolvedValue({ integrations: 1, checked: 0, queued: 0, failed: 0 });
    addCronJob = jest.fn();
    const scheduler = new DispatchSweepScheduler(
      { sweepCarrierDispatch: sweep } as unknown as IntegrationServiceService,
      { addCronJob } as unknown as SchedulerRegistry,
      {
        get: jest.fn((key: string, fallback?: unknown) =>
          env[key] !== undefined ? env[key] : fallback,
        ),
      } as unknown as ConfigService,
    );
    instances.push(scheduler);
    return scheduler;
  }

  it('⭐ sukut — yoqiq, har 10 daqiqa', () => {
    build().onModuleInit();
    expect(addCronJob).toHaveBeenCalledWith(
      'integration.dispatch_sweep.tick',
      expect.anything(),
    );
  });

  it.each([[false], ['false'], ['FALSE']])(
    'DISPATCH_SWEEP_ENABLED=%p — cron ulanmaydi',
    (value) => {
      build({ DISPATCH_SWEEP_ENABLED: value }).onModuleInit();
      expect(addCronJob).not.toHaveBeenCalled();
    },
  );

  it('tick: lookback va limit env bilan (chegaralangan)', async () => {
    const s = build({
      DISPATCH_SWEEP_LOOKBACK_HOURS: '9999',
      DISPATCH_SWEEP_LIMIT: '20',
    });
    await s.tick();
    expect(sweep).toHaveBeenCalledWith({ lookbackHours: 720, limit: 20 });
  });

  it('tick: sukut 72 soat / 200', async () => {
    const s = build();
    await s.tick();
    expect(sweep).toHaveBeenCalledWith({ lookbackHours: 72, limit: 200 });
  });

  it('ustma-ust tick o`tkazib yuboriladi, xato yutiladi', async () => {
    const s = build();
    let release!: () => void;
    sweep.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const first = s.tick();
    await s.tick();
    expect(sweep).toHaveBeenCalledTimes(1);
    release();
    await first;
    sweep.mockRejectedValueOnce(new Error('db down'));
    await expect(s.tick()).resolves.toBeUndefined();
    expect(s.isRunning()).toBe(false);
  });
});
