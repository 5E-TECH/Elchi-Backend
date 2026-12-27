import { setBusinessDaySchedule } from '@app/common';
import {
  INTAKE_HISTORY_MAX_DAYS,
  mergeIntakeProgress,
  resolveIntakeDayRange,
} from './intake-progress';

/**
 * wTu14ux7 — «Qabul va yaratish» kunlik hisobi: kutayotgan va bugun qabul
 * qilingan guruh natijalarini market bo'yicha birlashtirish.
 */
describe('wTu14ux7 — mergeIntakeProgress', () => {
  it('⭐ market bo`yicha birlashadi: total = waiting + received; jami yig`indi', () => {
    const res = mergeIntakeProgress(
      [
        { market_id: '37', count: '4' },
        { market_id: '5', count: '1' },
      ],
      [
        { market_id: '37', count: '6', amount: '1200000' },
        { market_id: '16', count: '2', amount: '400000.5' },
      ],
    );
    expect(res.markets).toEqual([
      {
        market_id: '37',
        total: 10,
        received: 6,
        waiting: 4,
        received_amount: 1200000,
      },
      {
        market_id: '5',
        total: 1,
        received: 0,
        waiting: 1,
        received_amount: 0,
      },
      {
        market_id: '16',
        total: 2,
        received: 2,
        waiting: 0,
        received_amount: 400000.5,
      },
    ]);
    expect(res.totals).toEqual({
      total: 13,
      received: 8,
      waiting: 5,
      received_amount: 1600000.5,
    });
  });

  it('tartib: ko`p kutayotgan → ko`p qabul qilingan → market_id (raqamli)', () => {
    const res = mergeIntakeProgress(
      [],
      [
        { market_id: '10', count: 3 },
        { market_id: '9', count: 3 },
        { market_id: '2', count: 5 },
      ],
    );
    expect(res.markets.map((m) => m.market_id)).toEqual(['2', '9', '10']);
  });

  it('bo`sh / noto`g`ri qatorlar o`tkazib yuboriladi (yolg`on 0 qatori yo`q)', () => {
    const res = mergeIntakeProgress(
      [
        { market_id: null, count: '3' },
        { market_id: '37', count: '0' },
        { market_id: '37', count: 'abc' },
      ],
      [{ market_id: ' ', count: 2 }],
    );
    expect(res.markets).toEqual([]);
    expect(res.totals).toEqual({
      total: 0,
      received: 0,
      waiting: 0,
      received_amount: 0,
    });
  });
});

/** rW9GHdyU — qabul tarixi kunlari. */
describe('rW9GHdyU — resolveIntakeDayRange', () => {
  /** 2026-12-01 15:00 Toshkent. */
  const NOW = new Date('2026-12-01T10:00:00.000Z');
  const range = (start_day?: string, end_day?: string) =>
    resolveIntakeDayRange({ start_day, end_day }, NOW);

  afterEach(() => setBusinessDaySchedule([]));

  it('⭐ sanasiz — joriy ish kuni (eski xulq)', () => {
    expect(range()).toEqual({
      business_day: '2026-12-01',
      start_day: '2026-12-01',
      end_day: '2026-12-01',
      start: new Date('2026-11-30T19:00:00.000Z'),
      end: new Date('2026-12-01T18:59:59.999Z'),
    });
    expect(range(' ', '')).toEqual(range());
  });

  it('⭐ bitta sana — o`sha bir kun; ikkalasi — oraliq (oxirgi kun ham kiradi)', () => {
    const oneDay = {
      business_day: '2026-12-01',
      start_day: '2026-11-30',
      end_day: '2026-11-30',
      start: new Date('2026-11-29T19:00:00.000Z'),
      end: new Date('2026-11-30T18:59:59.999Z'),
    };
    expect(range('2026-11-30')).toEqual(oneDay);
    expect(range(undefined, '2026-11-30')).toEqual(oneDay);
    expect(range('2026-11-28', '2026-11-30')).toMatchObject({
      start: new Date('2026-11-27T19:00:00.000Z'),
      end: new Date('2026-11-30T18:59:59.999Z'),
    });
  });

  it('⭐ kun almashish soati (05:00) hisobga olinadi', () => {
    setBusinessDaySchedule([{ from: '2026-11-01', time: '05:00' }]);
    expect(range('2026-11-30')).toMatchObject({
      start: new Date('2026-11-30T00:00:00.000Z'),
      end: new Date('2026-11-30T23:59:59.999Z'),
    });
    // 02:00 Toshkent — hali kechagi ish kuni.
    expect(
      resolveIntakeDayRange({}, new Date('2026-11-30T21:00:00.000Z')),
    ).toMatchObject({ business_day: '2026-11-30', start_day: '2026-11-30' });
  });

  it('⭐ noto`g`ri kun, teskari yoki juda uzun oraliq — xato', () => {
    expect(range('2026-02-30')).toEqual({
      error: expect.stringContaining('start_day') as string,
    });
    expect(range('2026-11-30', 'kecha')).toEqual({
      error: expect.stringContaining('end_day') as string,
    });
    expect(range('2026-12-01', '2026-11-30')).toHaveProperty('error');
    expect(range('2025-12-01', '2026-12-01')).not.toHaveProperty('error');
    expect(range('2025-11-30', '2026-12-01')).toEqual({
      error: expect.stringContaining(String(INTAKE_HISTORY_MAX_DAYS)) as string,
    });
  });
});
