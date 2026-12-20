import { Logger } from '@nestjs/common';
import { NotificationPriority } from '@app/common';
import {
  buildCancelDailyDigestPayload,
  buildCancelDigestBody,
  buildCancelDigestTelegramText,
  cancelDailyDigestSlot,
  readCancelDailyDigestConfig,
  type CancelDigestMarket,
} from './cancel-daily-digest';
import { CancelDailyDigestScheduler } from './cancel-daily-digest.scheduler';
import type { CancelDailyDigestService } from './cancel-daily-digest.service';
import {
  cancelReturnAwaitingSql,
  cancelReturnReceivedAtSql,
} from './cancel-return-waiting';
import { cancelReturnStageSql } from './cancel-return';

/**
 * Kunlik bekorlar jamlanmasi — sof qoidalar (DB'siz). SQL va takrordan himoya
 * haqiqiy Postgres'da: `cancel-daily-digest.pg.spec.ts`.
 */
const tashkent = (iso: string) => new Date(`${iso}+05:00`);
const env =
  (values: Record<string, unknown> = {}) =>
  (key: string): unknown =>
    values[key];
const CONFIG = readCancelDailyDigestConfig(env());
const SLOT = cancelDailyDigestSlot(tashkent('2026-12-20T20:05:00'), CONFIG)!;

const market = (
  overrides: Partial<CancelDigestMarket> = {},
): CancelDigestMarket => ({
  market_id: '37',
  cancelled: 12,
  arrived: 8,
  places: [
    { id: '1', name: 'Bosh ofis', waiting: 30 },
    { id: '10', name: 'Navoiy', waiting: 15 },
  ],
  ...overrides,
});

describe('sozlama (env)', () => {
  it('sukut: YOQIQ, 20:00 (Toshkent)', () => {
    expect(CONFIG).toEqual({ enabled: true, runMinute: 20 * 60 });
  });

  it("env'dan o'zgaradi; noto'g'ri yoki bo'sh qiymat — sukut (xizmat yiqilmaydi)", () => {
    expect(
      readCancelDailyDigestConfig(
        env({
          CANCEL_DAILY_DIGEST_ENABLED: 'false',
          CANCEL_DAILY_DIGEST_TIME: '18:30',
        }),
      ),
    ).toEqual({ enabled: false, runMinute: 18 * 60 + 30 });
    for (const time of ['', '25:00', '20', 'kech']) {
      expect(
        readCancelDailyDigestConfig(
          env({
            CANCEL_DAILY_DIGEST_ENABLED: '',
            CANCEL_DAILY_DIGEST_TIME: time,
          }),
        ),
      ).toEqual(CONFIG);
    }
  });
});

describe('yuborish vaqti', () => {
  it('20:00–22:00 oralig‘ida; oldin va keyin — yo‘q (tunda push bezovta qilmasin)', () => {
    const slotAt = (hhmm: string) =>
      cancelDailyDigestSlot(tashkent(`2026-12-20T${hhmm}:00`), CONFIG);
    expect(slotAt('19:59')).toBeNull();
    expect(slotAt('20:00')).not.toBeNull();
    expect(slotAt('21:59')).not.toBeNull();
    expect(slotAt('22:00')).toBeNull();
    expect(slotAt('00:10')).toBeNull();
  });

  it('ma’lumot oynasi — reja vaqtidan: kechikib yugursa ham [kecha 20:00, bugun 20:00)', () => {
    const late = cancelDailyDigestSlot(tashkent('2026-12-20T21:40:00'), CONFIG);
    expect(late).toEqual({
      day: '2026-12-20',
      from: tashkent('2026-12-19T20:00:00'),
      to: tashkent('2026-12-20T20:00:00'),
    });
    expect(late).toEqual(SLOT);
  });

  it('kechki vaqt (23:30) — yarim tundan keyin ham o‘sha kun', () => {
    const config = { enabled: true, runMinute: 23 * 60 + 30 };
    expect(
      cancelDailyDigestSlot(tashkent('2026-12-21T00:20:00'), config)?.day,
    ).toBe('2026-12-20');
  });
});

describe('matn', () => {
  it('⭐ bekorlar + yetib kelganlar + joylar', () => {
    expect(buildCancelDigestBody(market(), SLOT)).toBe(
      "12 ta buyurtma bekor bo'ldi, 8 ta bekor buyurtma ofis yoki filialga yetib keldi (kecha 20:00 dan beri). " +
        'Olib ketishga tayyor: 45 ta (Bosh ofis: 30, Navoiy: 15).',
    );
  });

  it('faqat bekor / faqat yetib kelgan — nol sonlar yozilmaydi', () => {
    expect(
      buildCancelDigestBody(market({ arrived: 0, places: [] }), SLOT),
    ).toBe("12 ta buyurtma bekor bo'ldi (kecha 20:00 dan beri).");
    const arrived = buildCancelDailyDigestPayload(
      market({ cancelled: 0 }),
      SLOT,
    );
    expect(arrived?.title).toBe('Ofis yoki filialga 8 ta bekor buyurtma keldi');
    expect(arrived?.body).not.toContain("bekor bo'ldi");
  });

  it('5 tadan ko‘p joy — «yana N joy»', () => {
    const places = Array.from({ length: 7 }, (_, i) => ({
      id: String(i + 1),
      name: `Filial ${i + 1}`,
      waiting: 7 - i,
    }));
    expect(buildCancelDigestBody(market({ places }), SLOT)).toContain(
      'Filial 5: 3, yana 2 joy)',
    );
    expect(buildCancelDigestTelegramText(market({ places }), SLOT)).toContain(
      '• yana 2 joy',
    );
  });

  it('Telegram — HTML, joy nomi escape qilinadi', () => {
    const text = buildCancelDigestTelegramText(
      market({ places: [{ id: '1', name: 'A <b> & C', waiting: 3 }] }),
      SLOT,
    );
    expect(text).toContain('<b>Bugungi bekorlar: 12 ta</b>');
    expect(text).toContain('Olib ketishga tayyor: <b>3 ta</b>');
    expect(text).toContain('• A &lt;b&gt; &amp; C: 3 ta');
  });
});

describe('payload', () => {
  it('⭐ marketga, push va «bekor» guruhi bilan; kunlik bitta qator; barqaror id', () => {
    const payload = buildCancelDailyDigestPayload(market(), SLOT);
    expect(payload).toMatchObject({
      type: 'order.cancel_daily_digest',
      category: 'order',
      priority: NotificationPriority.NORMAL,
      title: 'Bugungi bekorlar: 12 ta',
      link: '/new-orders/cancelled/37',
      recipient_ids: ['37'],
      group_key: 'cancel_daily:37:2026-12-20',
      channels: ['in_app', 'realtime', 'push', 'telegram'],
      telegram: { market_id: '37', group_type: 'cancel' },
      data: { cancelled: 12, arrived: 8, waiting: 45, day: '2026-12-20' },
    });
    const again = buildCancelDailyDigestPayload(
      market({ cancelled: 13 }),
      SLOT,
    );
    expect(again?.client_request_id).toBe(payload?.client_request_id);
    const otherDay = cancelDailyDigestSlot(
      tashkent('2026-12-21T20:05:00'),
      CONFIG,
    )!;
    expect(
      buildCancelDailyDigestPayload(market(), otherDay)?.client_request_id,
    ).not.toBe(payload?.client_request_id);
  });

  it('⭐ bugun yangilik yo‘q (kutayotgani bo‘lsa ham) — xabar yo‘q; noto‘g‘ri market — null', () => {
    expect(
      buildCancelDailyDigestPayload(market({ cancelled: 0, arrived: 0 }), SLOT),
    ).toBeNull();
    expect(
      buildCancelDailyDigestPayload(market({ market_id: '' }), SLOT),
    ).toBeNull();
  });
});

describe('SQL bo‘laklari (kutayotgan bekor)', () => {
  it('shart — BG1 `hq` / `branch` bosqichi; ombor va o‘chirilgan chiqarilgan', () => {
    const sql = cancelReturnAwaitingSql('o');
    expect(sql).toContain(cancelReturnStageSql('hq', 'o'));
    expect(sql).toContain(cancelReturnStageSql('branch', 'o'));
    expect(sql).toContain("o.fulfillment_source IS DISTINCT FROM 'WAREHOUSE'");
    expect(sql).toContain('o.is_deleted = false');
    expect(cancelReturnReceivedAtSql('"s"."t"', 'o')).toContain(
      "t.action = 'cancelled_post_received'",
    );
  });
});

describe('CancelDailyDigestScheduler', () => {
  const NOW = tashkent('2026-12-20T20:05:00');
  const make = (values: Record<string, unknown> = {}) => {
    const run = jest
      .fn()
      .mockResolvedValue({ locked: true, markets: 1, marked: 0 });
    const scheduler = new CancelDailyDigestScheduler(
      { run } as unknown as CancelDailyDigestService,
      { get: env(values) } as never,
    );
    return { run, scheduler };
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('⭐ kuniga bir marta: shu kuni qayta yugurmaydi, ertasi — yana', async () => {
    const { run, scheduler } = make();
    await scheduler.tick(tashkent('2026-12-20T19:50:00'));
    expect(run).not.toHaveBeenCalled();
    await scheduler.tick(NOW);
    await scheduler.tick(tashkent('2026-12-20T20:15:00'));
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(SLOT, NOW);
    await scheduler.tick(tashkent('2026-12-21T20:05:00'));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('xato yoki band qulf — kun «bajarildi» bo‘lmaydi, keyingi tik qayta urinadi', async () => {
    const { run, scheduler } = make();
    run.mockRejectedValueOnce(new Error('db down'));
    run.mockResolvedValueOnce({ locked: false, markets: 0, marked: 0 });
    await expect(scheduler.tick(NOW)).resolves.toBeNull();
    await scheduler.tick(NOW);
    await scheduler.tick(NOW);
    await scheduler.tick(NOW);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('CANCEL_DAILY_DIGEST_ENABLED=false — interval ham, yugurish ham yo‘q', async () => {
    jest.useFakeTimers();
    try {
      const { run, scheduler } = make({ CANCEL_DAILY_DIGEST_ENABLED: 'false' });
      scheduler.onModuleInit();
      expect(jest.getTimerCount()).toBe(0);
      await expect(scheduler.tick(NOW)).resolves.toBeNull();
      expect(run).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('yoqiq — interval ishga tushadi va modul yopilganda to‘xtaydi', () => {
    jest.useFakeTimers();
    try {
      const { scheduler } = make();
      scheduler.onModuleInit();
      expect(jest.getTimerCount()).toBe(1);
      scheduler.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
