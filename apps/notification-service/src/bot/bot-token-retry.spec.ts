import { Logger } from '@nestjs/common';
import {
  BotRuntimeService,
  TOKEN_CHECK_INTERVAL_MS,
  TOKEN_RETRY_DELAYS_MS,
} from './bot-runtime.service';
import { TelegramApiError } from './bot-transport.service';
import { ENV_BOT_TOKEN } from './testing/bot-kit-spec';

/**
 * (2026-12-18, release #982/#986 staging rollback) Boot'dagi getMe
 * vaqtinchalik xatosida (tarmoq / timeout / 5xx / 429) bot 5 daqiqalik
 * davriy tekshiruvni kutmaydi: 5 → 10 → 20 → 30 → 30 → 30 → 30 s da (jami
 * 155 s) qayta uriniladi — gateway obrazi qurilishi (~70 s) tugagach ham
 * urinadi va deploy readiness darvozasi ichida tiklanadi. 401/404 — qayta
 * urinish yo'q.
 * Readiness siyosati o'zgarmagan: token bor-u getMe o'tmagan — qizil.
 */
const networkError = () =>
  new TelegramApiError('getMe', 0, 'fetch failed (ETIMEDOUT)', null);
const ME = { id: 1, is_bot: true, username: 'elchi_bot' };

function makeRuntime(
  getMe: jest.Mock,
  env: Record<string, unknown> = {
    TELEGRAM_BOT_TOKEN: ENV_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: 'S3cret_token-for-telegram-0123456789',
  },
) {
  const transport = {
    getMe,
    getUpdates: jest.fn().mockResolvedValue([]),
    getWebhookInfo: jest.fn().mockResolvedValue({ url: '' }),
    describe: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
  const runtime = new BotRuntimeService(
    { get: (key: string) => env[key] } as never,
    transport as never,
    { dispatch: jest.fn() } as never,
    {
      getPollOffset: jest.fn().mockResolvedValue(0),
      setPollOffset: jest.fn().mockResolvedValue(undefined),
    } as never,
    {} as never,
  );
  /** Soxta taymerlar: [ms, fn, handle]; `clearTimeout` handle'ni o'chiradi. */
  const timers: Array<{ ms: number; fn: () => void; cleared: boolean }> = [];
  runtime.schedule = (fn: () => void, ms: number) => {
    const timer = { ms, fn, cleared: false };
    timers.push(timer);
    return timer as unknown as NodeJS.Timeout;
  };
  const pending = () => timers.filter((t) => !t.cleared);
  /** Kutayotgan BITTA tez urinishni yurgizadi va natijasini kutadi. */
  const fireRetry = async () => {
    const retries = pending().filter((t) => t.ms >= TOKEN_RETRY_DELAYS_MS[0]);
    expect(retries).toHaveLength(1);
    retries[0].cleared = true;
    retries[0].fn();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  return { runtime, transport, timers, pending, fireRetry };
}

describe('getMe boot — vaqtinchalik xatoda tez qayta urinish', () => {
  let clear: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    clear = jest.spyOn(global, 'clearTimeout').mockImplementation(((
      timer: { cleared?: boolean } | undefined,
    ) => {
      if (timer && typeof timer === 'object') timer.cleared = true;
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('⭐ boot: 2 marta tarmoq xatosi → 5 s, 10 s; 3-urinish ok → isDegraded false, boshqa taymer yo‘q', async () => {
    const getMe = jest
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce(ME);
    const { runtime, timers, pending, fireRetry } = makeRuntime(getMe);

    await runtime.onApplicationBootstrap();
    expect(runtime.isDegraded()).toBe(true);
    expect(runtime.health().error_kind).toBe('timeout');

    await fireRetry();
    expect(runtime.isDegraded()).toBe(true);
    await fireRetry();

    expect(getMe).toHaveBeenCalledTimes(3);
    expect(timers.map((t) => t.ms)).toEqual([5_000, 10_000]);
    expect(runtime.isDegraded()).toBe(false);
    expect(runtime.health()).toEqual(
      expect.objectContaining({
        healthy: true,
        username: 'elchi_bot',
        error_kind: null,
      }),
    );
    expect(pending()).toHaveLength(0);
  });

  it('⭐ urinishlar 5 → 10 → 20 → 30 → 30 → 30 → 30 s (jami 155 s), keyin faqat davriy; davriy ok — hisob qaytadan', async () => {
    const SERIES = [5_000, 10_000, 20_000, 30_000, 30_000, 30_000, 30_000];
    expect([...TOKEN_RETRY_DELAYS_MS]).toEqual(SERIES);
    const total = TOKEN_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(total).toBe(155_000);
    // Gateway qurilishidan (~70 s) uzun, davriy tekshiruvdan (5 daq) qisqa.
    expect(total).toBeGreaterThan(120_000);
    expect(total).toBeLessThan(TOKEN_CHECK_INTERVAL_MS);
    const getMe = jest.fn().mockRejectedValue(networkError());
    const { runtime, timers, pending, fireRetry } = makeRuntime(getMe);

    await runtime.onApplicationBootstrap();
    for (let i = 0; i < SERIES.length; i += 1) await fireRetry();
    expect(getMe).toHaveBeenCalledTimes(1 + SERIES.length);
    expect(timers.map((t) => t.ms)).toEqual(SERIES);
    // Hammasi yiqildi — tez urinish tugadi, faqat davriy (5 daq) qoladi.
    expect(pending()).toHaveLength(0);
    // Davriy tekshiruv (5 daq) xatosi yangi tez urinish boshlamaydi.
    await runtime.checkToken();
    expect(pending()).toHaveLength(0);
    expect(runtime.isDegraded()).toBe(true);

    // Davriy tekshiruv o'tdi → keyingi uzilishda yana 5 s dan.
    getMe.mockResolvedValueOnce(ME);
    await runtime.checkToken();
    expect(runtime.isDegraded()).toBe(false);
    getMe.mockRejectedValueOnce(networkError());
    await runtime.checkToken();
    expect(pending().map((t) => t.ms)).toEqual([5_000]);
  });

  it.each([401, 404])(
    '⭐ getMe %i (token rad etilgan) — qayta urinish yo‘q',
    async (status) => {
      const getMe = jest
        .fn()
        .mockRejectedValue(
          new TelegramApiError('getMe', status, 'Unauthorized', null),
        );
      const { runtime, timers } = makeRuntime(getMe);
      await runtime.onApplicationBootstrap();
      expect(timers).toHaveLength(0);
      expect(getMe).toHaveBeenCalledTimes(1);
      expect(runtime.health().restart_required).toBe(true);
    },
  );

  it('urinish paytida 401 — taymer o‘chadi, keyingi urinish yo‘q', async () => {
    const getMe = jest
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(
        new TelegramApiError('getMe', 401, 'Unauthorized', null),
      );
    const { runtime, pending, fireRetry } = makeRuntime(getMe);
    await runtime.onApplicationBootstrap();
    await fireRetry();
    expect(pending()).toHaveLength(0);
    expect(runtime.health().restart_required).toBe(true);
  });

  it('⭐ 429 — `retry_after` dan oldin urinilmaydi; juda uzoq bo‘lsa — davriy tekshiruvga qoladi', async () => {
    const getMe = jest
      .fn()
      .mockRejectedValueOnce(
        new TelegramApiError('getMe', 429, 'Too Many Requests', 25),
      );
    const { runtime, pending } = makeRuntime(getMe);
    await runtime.onApplicationBootstrap();
    expect(pending().map((t) => t.ms)).toEqual([25_000]);

    const slow = makeRuntime(
      jest
        .fn()
        .mockRejectedValueOnce(
          new TelegramApiError(
            'getMe',
            429,
            'Too Many Requests',
            TOKEN_CHECK_INTERVAL_MS / 1_000,
          ),
        ),
    );
    await slow.runtime.onApplicationBootstrap();
    expect(slow.timers).toHaveLength(0);
  });

  it('5xx ham vaqtinchalik — qayta uriniladi; bir paytda bittadan ortiq taymer yo‘q', async () => {
    const getMe = jest
      .fn()
      .mockRejectedValue(
        new TelegramApiError('getMe', 502, 'Bad Gateway', null),
      );
    const { runtime, pending } = makeRuntime(getMe);
    await runtime.onApplicationBootstrap();
    // Taymer kutayotganda davriy tekshiruv / «Qayta tekshirish» ham yiqildi.
    await runtime.checkToken();
    await runtime.recheck();
    expect(pending().map((t) => t.ms)).toEqual([5_000]);
  });

  it('⭐ onModuleDestroy — kutayotgan taymer o‘chiriladi; yo‘ldagi tekshiruv yangisini qo‘ymaydi', async () => {
    let rejectInFlight: (e: unknown) => void = () => undefined;
    const getMe = jest
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectInFlight = reject;
          }),
      );
    const { runtime, timers, pending } = makeRuntime(getMe);
    await runtime.onApplicationBootstrap();
    expect(pending()).toHaveLength(1);

    const inFlight = runtime.checkToken();
    runtime.onModuleDestroy();
    expect(clear).toHaveBeenCalledWith(timers[0]);
    expect(pending()).toHaveLength(0);

    rejectInFlight(networkError());
    await inFlight;
    expect(pending()).toHaveLength(0);
    expect(timers).toHaveLength(1);
  });

  it('polling: boot getMe o‘tmagan — token tiklangach polling boshlanadi (bir marta)', async () => {
    const getMe = jest
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockResolvedValue(ME);
    const { runtime, transport, fireRetry } = makeRuntime(getMe, {
      TELEGRAM_BOT_TOKEN: ENV_BOT_TOKEN,
      TELEGRAM_BOT_MODE: 'polling',
      BOT_POLLING_LEADER: true,
    });
    await runtime.onApplicationBootstrap();
    expect(transport.getWebhookInfo).not.toHaveBeenCalled();

    await fireRetry();
    expect(runtime.isDegraded()).toBe(false);
    expect(transport.getWebhookInfo).toHaveBeenCalledTimes(1);
    expect(transport.getUpdates).toHaveBeenCalledTimes(1);

    // Keyingi uzilish va tiklanish — polling qayta boshlanmaydi.
    getMe.mockRejectedValueOnce(networkError());
    await runtime.checkToken();
    getMe.mockResolvedValueOnce(ME);
    await runtime.checkToken();
    expect(transport.getWebhookInfo).toHaveBeenCalledTimes(1);
    runtime.onModuleDestroy();
  });
});
