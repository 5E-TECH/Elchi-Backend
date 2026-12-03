import {
  computeRestatedBalances,
  loadRestatementFixes,
  withRestatedBalance,
  type RestatementFix,
} from './restated-balance';

/**
 * J2LZT8tG — mig 259 kechikkan tuzatishi: sotuv bilan tuzatish orasidagi qatorlarga qayta hisoblangan qoldiq.
 * Misol (prod «Qashqadaryo Ramzi» shaklida): menejer sotuvlari jami 120 000 ulush yetishmovchiligi, keyin
 * #8083 o'tkazma (qoldiq 1 110 000), keyin migratsiya tuzatishi (qoldiq 990 000).
 */
describe('restated-balance (J2LZT8tG)', () => {
  const BRANCH = '94';
  const at = (iso: string) => new Date(iso);
  const fix = (extra: Partial<RestatementFix> = {}): RestatementFix => ({
    cashbox_id: BRANCH,
    history_id: '9001',
    amount: 120_000,
    sold_at: at('2026-12-01T09:00:00.000Z'),
    fixed_at: at('2026-12-05T05:00:00.000Z'),
    ...extra,
  });
  const row = (
    id: string,
    createdAt: string,
    balance_after: number,
    cashbox_id = BRANCH,
  ) => ({
    id,
    cashbox_id,
    createdAt: at(createdAt),
    balance_after,
  });

  it('⭐ sotuvdan keyin, tuzatishdan oldingi qator: balance_after − tuzatish (#8083 1 110 000 → 990 000)', () => {
    const rows = [
      row('8083', '2026-12-03T06:00:00.000Z', 1_110_000),
      row('9001', '2026-12-05T05:00:00.000Z', 990_000), // tuzatish qatorining o'zi
      row('9002', '2026-12-05T06:00:00.000Z', 1_040_000), // tuzatishdan keyin
      row('7000', '2026-11-30T06:00:00.000Z', 3_817_000), // sotuvdan oldin
    ];
    const restated = computeRestatedBalances(rows, [fix()]);
    expect(restated.get('8083')).toBe(990_000);
    expect(restated.has('9001')).toBe(false);
    expect(restated.has('9002')).toBe(false);
    expect(restated.has('7000')).toBe(false);
  });

  it("bir nechta tuzatish: faqat sotuvi qatordan oldin bo'lganlari ayiriladi", () => {
    const fixes = [
      fix({
        history_id: '9001',
        amount: 40_000,
        sold_at: at('2026-12-01T09:00:00.000Z'),
      }),
      fix({
        history_id: '9002',
        amount: 80_000,
        sold_at: at('2026-12-03T09:00:00.000Z'),
      }),
    ];
    const restated = computeRestatedBalances(
      [
        row('8000', '2026-12-02T06:00:00.000Z', 500_000),
        row('8100', '2026-12-04T06:00:00.000Z', 600_000),
      ],
      fixes,
    );
    expect(restated.get('8000')).toBe(460_000);
    expect(restated.get('8100')).toBe(480_000);
  });

  it('boshqa kassa qatori va bir vaqtdagi tartib (`createdAt`, keyin `id`)', () => {
    const sameTime = '2026-12-05T05:00:00.000Z';
    const restated = computeRestatedBalances(
      [
        row('8999', sameTime, 1_110_000), // tuzatish bilan bir lahzada, id kichik — undan oldin
        row('9100', sameTime, 990_000), // id katta — keyin
        row('8083', '2026-12-03T06:00:00.000Z', 7_096_000, '1'), // asosiy kassa — tegmaydi
      ],
      [fix()],
    );
    expect(restated.get('8999')).toBe(990_000);
    expect(restated.has('9100')).toBe(false);
    expect(restated.has('8083')).toBe(false);
  });

  it("tiyinlar yo'qolmaydi; tuzatish bo'lmasa — bo'sh", () => {
    expect(
      computeRestatedBalances(
        [row('1', '2026-12-02T00:00:00.000Z', 100.1)],
        [fix({ amount: 0.2 })],
      ).get('1'),
    ).toBe(99.9);
    expect(
      computeRestatedBalances([row('1', '2026-12-02T00:00:00.000Z', 1)], [])
        .size,
    ).toBe(0);
  });

  it("withRestatedBalance faqat ta'sir qilingan qatorga maydon qo'shadi", () => {
    const out = withRestatedBalance(
      [
        { id: '1', balance_after: 5 },
        { id: '2', balance_after: 7 },
      ],
      new Map([['1', 3]]),
    );
    expect(out[0]).toEqual({
      id: '1',
      balance_after: 5,
      restated_balance_after: 3,
    });
    expect(out[1]).toEqual({ id: '2', balance_after: 7 });
  });

  it("loadRestatementFixes: jadval/ustun yo'q — so'rovsiz bo'sh; bor — bitta so'rov", async () => {
    const notReady = {
      query: jest.fn().mockResolvedValueOnce([{ ready: false }]),
    };
    await expect(
      loadRestatementFixes(notReady as never, ['94']),
    ).resolves.toEqual([]);
    expect(notReady.query).toHaveBeenCalledTimes(1);

    const empty = { query: jest.fn() };
    await expect(
      loadRestatementFixes(empty as never, ['', 'abc']),
    ).resolves.toEqual([]);
    expect(empty.query).not.toHaveBeenCalled();

    const ready = {
      query: jest
        .fn()
        .mockResolvedValueOnce([{ ready: true }])
        .mockResolvedValueOnce([
          {
            cashbox_id: '94',
            history_id: '9001',
            amount: '120000.00',
            sold_at: '2026-12-01T09:00:00.000Z',
            fixed_at: at('2026-12-05T05:00:00.000Z'),
          },
        ]),
    };
    const fixes = await loadRestatementFixes(ready as never, ['94', '94', '1']);
    expect(fixes).toEqual([fix()]);
    expect(ready.query.mock.calls[1][1]).toEqual([['94', '1']]);
  });
});
