import { mergeIntakeProgress } from './intake-progress';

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
        { market_id: '37', count: '6' },
        { market_id: '16', count: '2' },
      ],
    );
    expect(res.markets).toEqual([
      { market_id: '37', total: 10, received: 6, waiting: 4 },
      { market_id: '5', total: 1, received: 0, waiting: 1 },
      { market_id: '16', total: 2, received: 2, waiting: 0 },
    ]);
    expect(res.totals).toEqual({ total: 13, received: 8, waiting: 5 });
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
    expect(res.totals).toEqual({ total: 0, received: 0, waiting: 0 });
  });
});
