import { marketConfirmedDue, marketKassaConfirmedDue } from './sale-amounts';

/**
 * «Berilishi kerak · tasdiqlangan» — berilgan pul AVVAL tasdiqlangandan
 * ayriladi (ega 2026-12-11, «1-yo'l»). Finance pulni buyurtmalarga
 * YARATILGAN vaqti bo'yicha FIFO yozadi (o'zgarmagan) — bu spec shu FIFO'ni
 * taqlid qiladi va SQL ustunlari (`confirmed_unpaid`, `unconfirmed_paid`)
 * kabi yig'indilarni `marketConfirmedDue` ga beradi. Haqiqiy Postgres
 * varianti — `sale-amounts.8Bn5CEjh.pg.spec.ts`.
 */
type Sale = {
  /** Sof summa: narx − pochta puli − qo'shimcha xarajat. */
  net: number;
  /** Sotgan filial muddati o'tganmi. */
  confirmed: boolean;
  paid: number;
};

/** Finance FIFO: eng eski (ro'yxatda birinchi) buyurtmadan boshlab yozadi. */
function payFifo(sales: Sale[], amount: number): void {
  let left = amount;
  for (const sale of sales) {
    const take = Math.min(Math.max(sale.net - sale.paid, 0), left);
    sale.paid += take;
    left -= take;
  }
}

function amounts(sales: Sale[], otherExtraCost = 0) {
  const sum = (rows: Sale[], pick: (s: Sale) => number) =>
    rows.reduce((total, s) => total + pick(s), 0);
  const confirmedRows = sales.filter((s) => s.confirmed);
  const waitingRows = sales.filter((s) => !s.confirmed);
  const sold = sum(sales, (s) => s.net - s.paid) - otherExtraCost;
  const confirmed = marketConfirmedDue({
    confirmedUnpaid: sum(confirmedRows, (s) => s.net - s.paid),
    unconfirmedPaid: sum(waitingRows, (s) => s.paid),
    otherExtraCost,
  });
  return { sold, confirmed, waiting: sold - confirmed };
}

describe('marketConfirmedDue — berilgan pul avval tasdiqlangandan (1-yo`l)', () => {
  it('⭐ Dilshod misoli: A 200 000 kutmoqda (eski), B 300 000 tasdiqlangan — 300 000 to`lansa tasdiqlangan 0, kutmoqda 200 000', () => {
    const sales: Sale[] = [
      { net: 200_000, confirmed: false, paid: 0 },
      { net: 300_000, confirmed: true, paid: 0 },
    ];
    expect(amounts(sales)).toEqual({
      sold: 500_000,
      confirmed: 300_000,
      waiting: 200_000,
    });

    payFifo(sales, 300_000);
    // FIFO o'zgarmagan: A to'liq yopildi, B ga 100 000.
    expect(sales.map((s) => s.paid)).toEqual([200_000, 100_000]);
    expect(amounts(sales)).toEqual({
      sold: 200_000,
      confirmed: 0,
      waiting: 200_000,
    });
  });

  it('⭐ test server 3b: HQ 72 (553 eski, kutmoqda), filial 24 (554 tasdiqlangan) — 400 000 dan keyin tasdiqlangan 0, sotilgan 150 000', () => {
    const sales: Sale[] = [
      { net: 275_000, confirmed: false, paid: 100_000 },
      { net: 375_000, confirmed: true, paid: 0 },
    ];
    // 553 ga avval 100 000 naqd berilgan (u paytda HQ 24 — tasdiqlangan edi).
    expect(amounts(sales)).toEqual({
      sold: 550_000,
      confirmed: 275_000,
      waiting: 275_000,
    });

    payFifo(sales, 400_000);
    expect(sales.map((s) => s.paid)).toEqual([275_000, 225_000]);
    // Eski hisob: 375 000 − 225 000 = 150 000 «tasdiqlangan» qolardi.
    expect(amounts(sales)).toEqual({
      sold: 150_000,
      confirmed: 0,
      waiting: 150_000,
    });

    // Qolgan 150 000 ham to'landi — hammasi 0.
    payFifo(sales, 150_000);
    expect(amounts(sales)).toEqual({ sold: 0, confirmed: 0, waiting: 0 });
  });

  it('to`lov yo`q — avvalgidek: tasdiqlanganlar qoldig`i minus sotilmaganlar xarajati', () => {
    const sales: Sale[] = [
      { net: 100_000, confirmed: true, paid: 0 },
      { net: 50_000, confirmed: false, paid: 0 },
    ];
    expect(amounts(sales, 20_000)).toEqual({
      sold: 130_000,
      confirmed: 80_000,
      waiting: 50_000,
    });
  });

  it('hamma filialda bir xil muddat (eski buyurtma tasdiqlangan) — natija avvalgidek', () => {
    const sales: Sale[] = [
      { net: 275_000, confirmed: true, paid: 0 },
      { net: 375_000, confirmed: false, paid: 0 },
    ];
    payFifo(sales, 100_000);
    // Pul tasdiqlangan eski buyurtmaga tushdi — eski va yangi hisob bir xil.
    expect(amounts(sales)).toEqual({
      sold: 550_000,
      confirmed: 175_000,
      waiting: 375_000,
    });
  });

  it('manfiy bo`lmaydi: oldindan berilgan pul yoki xarajat tasdiqlangandan ko`p — 0', () => {
    expect(
      marketConfirmedDue({
        confirmedUnpaid: 150_000,
        unconfirmedPaid: 275_000,
        otherExtraCost: 0,
      }),
    ).toBe(0);
    expect(
      marketConfirmedDue({
        confirmedUnpaid: 10_000,
        unconfirmedPaid: 0,
        otherExtraCost: 40_000,
      }),
    ).toBe(0);
    expect(
      marketConfirmedDue({
        confirmedUnpaid: 0.3,
        unconfirmedPaid: 0.1,
        otherExtraCost: 0.2,
      }),
    ).toBe(0);
  });
});

describe('marketKassaConfirmedDue — «Berilishi kerak» market kassasidan (2026-12-15)', () => {
  it('⭐ prod Yasinshop: kassa 1 368 000, kutayotgan 445 000 va −40 000 — tasdiqlangan 963 000', () => {
    expect(
      marketKassaConfirmedDue({ kassa: 1_368_000, pending: 445_000 - 40_000 }),
    ).toBe(963_000);
  });

  it('kutayotgan manfiy (0 so`mlik qisman sotuv) — tasdiqlangan kassadan oshmaydi', () => {
    expect(marketKassaConfirmedDue({ kassa: 923_000, pending: -40_000 })).toBe(
      923_000,
    );
  });

  it('hammasi kutmoqda yoki kassa ≤ 0 — 0', () => {
    expect(marketKassaConfirmedDue({ kassa: 445_000, pending: 445_000 })).toBe(
      0,
    );
    expect(marketKassaConfirmedDue({ kassa: 100_000, pending: 445_000 })).toBe(
      0,
    );
    expect(marketKassaConfirmedDue({ kassa: -172_000, pending: 0 })).toBe(0);
    expect(marketKassaConfirmedDue({ kassa: -172_000, pending: -40_000 })).toBe(
      0,
    );
    expect(marketKassaConfirmedDue({ kassa: 0, pending: -40_000 })).toBe(0);
  });

  it('tiyinlar yaxlitlanadi', () => {
    expect(marketKassaConfirmedDue({ kassa: 100.3, pending: 0.1 })).toBe(100.2);
  });
});
