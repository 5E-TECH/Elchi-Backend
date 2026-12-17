/**
 * `rmqSend` — modul funksiyasi; import mijozni identity-service'da yaratadi.
 * Uni mock qilamiz, aks holda test RMQ ulanishini kutib qolardi.
 */
jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return { ...actual, rmqSend: jest.fn() };
});

import { rmqSend as rmqSendFn } from '@app/common';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';

const rmqSend = rmqSendFn as unknown as jest.Mock;

/**
 * 3-BOSQICH: TASHQI SAYTDAN IMPORT.
 *
 * Ikki nuqson qulflanadi:
 *
 * EI-06 — `region_id` bigint FK, sayt esa u yerga "Toshkent" kabi MATN
 * yuborishi mumkin edi va u XOM yozilardi. Postgres tip xatosi (`22P02`)
 * chiqarardi, import esa bittalab ketgani uchun partiya YARIM YO'LDA
 * uzilardi — bir qismi yaratilib, qolgani yo'q.
 *
 * EI-12 — import qilingan buyurtmada MAHSULOT QATORLARI umuman yo'q edi:
 * operator narxi bor, ichida nima borligi ko'rinmaydigan posilkani ko'rardi
 * va qisman sotish ishlamasdi.
 */

function svc() {
  rmqSend.mockResolvedValue({ data: { id: 'c1' } });
  const created: Record<string, any>[] = [];
  const s = Object.create(
    OrderLifecycleService.prototype,
  ) as OrderLifecycleService & Record<string, any>;

  Object.assign(s, {
    // Qulf alohida sinovda (`lifecycle/external-duplicate-check.spec.ts`).
    withExternalImportLock: (_id: string, work: () => Promise<unknown>) =>
      work(),
    orderRepo: { findOne: jest.fn().mockResolvedValue(null) },
    lookup: {
      getIntegrationById: jest.fn().mockResolvedValue({
        id: '5',
        slug: 'donoxon',
        market_id: '500',
        is_active: true,
        field_mapping: {},
      }),
      // Mos kelmasa `null` — zaxira tuman YO'Q (2026-11-25).
      resolveExternalDistrict: jest
        .fn()
        .mockResolvedValue({ id: '12', sato_code: null }),
      /**
       * fix3b (LC-13): `region` son bo'lmasa (yoki yo'q bo'lsa) viloyat
       * tumandan olinadi (`logistics.district.find_by_id`).
       */
      resolveRegionIdForDistrict: jest.fn().mockResolvedValue('9'),
    },
    create: jest.fn((dto: Record<string, any>) => {
      created.push(dto);
      return Promise.resolve({ id: String(created.length), ...dto });
    }),
    badRequest: (m: string) => {
      throw Object.assign(new Error(m), { statusCode: 400 });
    },
  });
  return { s, created };
}

const run = async (order: Record<string, unknown>) => {
  const { s, created } = svc();
  await (s as any).receiveExternalOrders({
    integration_id: '5',
    orders: [order],
  });
  return created[0];
};

/** To'liq javobni qaytaradi — `skipped` sabablarini ko'rish uchun. */
const runFull = async (
  order: Record<string, unknown>,
  options?: { strict?: boolean },
  over?: (svcObj: any) => void,
) => {
  const { s, created } = svc();
  over?.(s);
  const res: any = await (s as any).receiveExternalOrders({
    integration_id: '5',
    orders: [order],
    options,
  });
  return { res, created };
};

const VALID = { id: 'X1', phone: '+998901112233', total_price: 100 };

describe("EI-06 — `region` matn bo'lsa 500 bermaydi", () => {
  /**
   * fix3b (LC-13): son bo'lmagan / bo'sh `region` endi NULL emas — viloyat
   * tumandan aniqlanadi (mock: '9'). Xom matn baribir HECH QACHON
   * yozilmaydi (EI-06).
   */
  it('⭐ MATN region xom yozilmaydi — viloyat tumandan olinadi (LC-13)', async () => {
    const dto = await run({
      id: 'X1',
      phone: '+998901112233',
      full_name: 'Ali',
      region: 'Toshkent',
    });
    expect(dto.region_id).toBe('9');
  });

  /**
   * Prod 2026-11-24: ilgari SON xom saqlanardi. Saytlar esa SOATO viloyat
   * kodini (1703) yuboradi — u Elchi viloyat id'si emas.
   */
  it('⭐ SON region ham xom YOZILMAYDI — viloyat tumandan olinadi', async () => {
    const { s, created } = svc();
    await (s as any).receiveExternalOrders({
      integration_id: '5',
      orders: [{ id: 'X2', phone: '+998901112233', region: 1703 }],
    });
    expect(created[0].region_id).toBe('9');
    expect((s as any).lookup.resolveRegionIdForDistrict).toHaveBeenCalledWith(
      '12',
    );
  });

  it("bo'sh va yo'q qiymat — tumandan olinadi (endi NULL emas)", async () => {
    expect(
      (await run({ id: 'X3', phone: '+998901112233', region: '' })).region_id,
    ).toBe('9');
    expect((await run({ id: 'X4', phone: '+998901112233' })).region_id).toBe(
      '9',
    );
  });

  it('⭐ aralash qiymat ham rad etiladi (SQL injektsiya shakli ham)', async () => {
    /**
     * `14; DROP TABLE` kabi qiymat ham SON emas. Parametrlangan so'rov
     * himoya qiladi, lekin bu yerda ham to'siq bo'lishi yaxshi.
     */
    const dto = await run({
      id: 'X5',
      phone: '+998901112233',
      region: '14; DROP TABLE orders',
    });
    expect(dto.region_id).toBe('9');
  });

  it('viloyat aniqlangan TUMANDAN olinadi', async () => {
    const { s, created } = svc();
    await (s as any).receiveExternalOrders({
      integration_id: '5',
      orders: [
        {
          id: 'X6',
          phone: '+998901112233',
          region: 'Buxoro',
          district: '1726269',
        },
      ],
    });
    expect(created[0].region_id).toBe('9');
    expect(created[0].district_id).toBe('12');
    expect((s as any).lookup.resolveRegionIdForDistrict).toHaveBeenCalledWith(
      '12',
    );
  });

  it('⭐ viloyat baribir aniqlanmasa — qator YARATILMAYDI, mijoz ham yaratilmaydi (region_unresolved)', async () => {
    rmqSend.mockClear();
    const { res, created } = await runFull(
      { ...VALID, region: 'Toshkent' },
      undefined,
      (svcObj) => {
        svcObj.lookup.resolveRegionIdForDistrict = jest
          .fn()
          .mockResolvedValue(null);
      },
    );

    expect(created).toHaveLength(0);
    expect(res.data.skipped[0]).toMatchObject({
      external_id: 'X1',
      reason: 'region_unresolved',
    });
    // Mijoz (identity.customer.create) yetim qolmasin.
    expect(rmqSend).not.toHaveBeenCalled();
  });
});

describe('EI-12 — mahsulot qatorlari', () => {
  it('⭐ `items` massivi buyurtma qatorlariga aylanadi', async () => {
    const dto = await run({
      id: 'Y1',
      phone: '+998901112233',
      items: [
        { name: 'Telefon', quantity: 2 },
        { name: 'Quloqchin', quantity: 1 },
      ],
    });
    expect(dto.items).toEqual([
      { product_id: null, product_name: 'Telefon', quantity: 2 },
      { product_id: null, product_name: 'Quloqchin', quantity: 1 },
    ]);
  });

  it("⭐ katalogga BOG'LANMAYDI (`product_id: null`)", async () => {
    /**
     * Ataylab: kichik saytlarning mahsulot id'lari bizning katalogimizga mos
     * kelmaydi va har nomni katalogda yaratish uni axlatga to'ldirardi.
     */
    const dto = await run({
      id: 'Y2',
      phone: '+998901112233',
      items: [{ name: 'Narsa' }],
    });
    expect(dto.items[0].product_id).toBeNull();
    expect(dto.items[0].quantity).toBe(1);
  });

  it('nomsiz qator TASHLANADI', async () => {
    // Yarim to'ldirilgan qator buyurtmani buzardi.
    const dto = await run({
      id: 'Y3',
      phone: '+998901112233',
      items: [{ name: '' }, { name: '   ' }, { name: 'Bor' }],
    });
    expect(dto.items).toHaveLength(1);
    expect(dto.items[0].product_name).toBe('Bor');
  });

  it("noto'g'ri son 1 ga tushadi", async () => {
    const dto = await run({
      id: 'Y4',
      phone: '+998901112233',
      items: [
        { name: 'A', quantity: -5 },
        { name: 'B', quantity: 'salom' },
      ],
    });
    expect(dto.items.map((i: any) => i.quantity)).toEqual([1, 1]);
  });

  it.each([undefined, null, 5, true, { name: 'Telefon' }, '', '  '])(
    "`items` massiv ham, matn ham bo'lmasa bo'sh ro'yxat — yiqilmaydi (%p)",
    async (items) => {
      const dto = await run({ id: 'Y5', phone: '+998901112233', items });
      expect(dto.items).toEqual([]);
    },
  );
});

/**
 * Prod 2026-11-25: Lidershop va Alion `items` ni MATN qilib yuboradi. Ilgari
 * matn tashlanardi — buyurtma mahsulotsiz (`product_quantity = 0`) tushardi.
 * Ajratish qoidasi — `lifecycle/external-items-text.spec.ts`.
 */
describe("⭐ `items` matn bo'lib kelganda mahsulot qatori yoziladi", () => {
  it('⭐ prod holati: nom va son matndan, katalogga bog`lanmaydi', async () => {
    const dto = await run({
      ...VALID,
      items: "Diskali soat x 1 = 99 000 so'm",
      total_count: 1,
    });
    expect(dto.items).toEqual([
      { product_id: null, product_name: 'Diskali soat', quantity: 1 },
    ]);
  });

  it('bir nechta qator — har biri alohida', async () => {
    const dto = await run({
      ...VALID,
      items: "Soat x 1 = 99 000 so'm, Kamar x 2 = 50 000 so'm",
      total_count: 3,
    });
    expect(dto.items).toEqual([
      { product_id: null, product_name: 'Soat', quantity: 1 },
      { product_id: null, product_name: 'Kamar', quantity: 2 },
    ]);
  });

  it('⭐ ajralmaydigan matn — bitta qator, soni `total_count`', async () => {
    const dto = await run({ ...VALID, items: 'salom', total_count: '3' });
    expect(dto.items).toEqual([
      { product_id: null, product_name: 'salom', quantity: 3 },
    ]);
  });

  it('`total_count` yo`q — soni 1', async () => {
    const dto = await run({ ...VALID, items: 'salom' });
    expect(dto.items).toEqual([
      { product_id: null, product_name: 'salom', quantity: 1 },
    ]);
  });

  it('⭐ SUMMA matndan olinmaydi — narx avvalgidek maydonlardan', async () => {
    const dto = await run({
      ...VALID,
      total_price: 150000,
      delivery_price: 30000,
      items: "Diskali soat x 1 = 99 000 so'm",
    });
    expect(dto.total_price).toBe(180000);

    const noPrice = await run({
      id: 'X1',
      phone: '+998901112233',
      items: "Diskali soat x 1 = 99 000 so'm",
    });
    expect(noPrice.total_price).toBe(0);
  });

  it('maydon nomlari ulanish xaritasidan (`items_field`, `total_count_field`)', async () => {
    const { created } = await runFull(
      { ...VALID, order: { goods: 'salom', count: 4 }, items: 'boshqa' },
      undefined,
      (svcObj) => {
        svcObj.lookup.getIntegrationById.mockResolvedValue({
          id: '5',
          slug: 'lidershop',
          market_id: '500',
          is_active: true,
          field_mapping: {
            items_field: 'order.goods',
            total_count_field: 'order.count',
          },
        });
      },
    );
    expect(created[0].items).toEqual([
      { product_id: null, product_name: 'salom', quantity: 4 },
    ]);
  });
});

describe('⭐ NARX — `NaN` moliyani zaharlaydi', () => {
  /**
   * ADVERSARIAL TOPILMA (kritik). `Number('250 000')` → `NaN`,
   * `Math.max(NaN, 0)` → `NaN`. Postgres `numeric` ustuni `NaN` ni QABUL
   * QILADI, ya'ni xato chiqmaydi: buyurtma yaratiladi va undan keyin
   * market hisobi, kassa yig'indisi, dashboard — hammasi `NaN` bo'lib
   * qoladi. Eng yomon turdagi xato: jimgina va butun moliyani buzadi.
   */
  it.each([
    'tekin',
    "150 000 so'm",
    // Vergul va nuqta — bir ma'noli emas (99 ming yoki 99), taxmin QILINMAYDI.
    '99,000',
    '1,500,000',
    '150,5',
    '150 000,50',
    '150 000.50',
    // Minglik bo'linishi emas.
    '15 0',
    '1500 000',
    '150 00',
    '150  000',
    '0 150',
    '-150 000',
    '1 000 000 000 000',
    ['150 000'],
    true,
    NaN,
  ])("son bo'lmagan narx qatorni TASHLAYDI (%p)", async (total_price) => {
    const { res, created } = await runFull({ ...VALID, total_price });

    expect(created).toHaveLength(0);
    expect(res.data.skipped[0]).toMatchObject({ reason: 'price_invalid' });
  });

  /**
   * Ega qarori 2026-11-25: sayt narxni minglik bo'shlig'i bilan yuborsa
   * («150 000») — 150000 deb o'qiladi. FAQAT shu yozuv; vergul, nuqta va
   * valyuta avvalgidek rad etiladi (yuqoridagi jadval).
   */
  it.each([
    ['150 000', 150000],
    ['99 000', 99000],
    ['1 500 000', 1500000],
    [' 150 000 ', 150000],
    ['150\u00a0000', 150000],
    ['150\u202f000', 150000],
    ['150\u2009000', 150000],
    ['999 999 999 999', 999999999999],
  ])('⭐ minglik bo`shlig`i bilan yozilgan narx: %p → %p', async (raw, sum) => {
    const { res, created } = await runFull({ ...VALID, total_price: raw });

    expect(res.data.skipped).toEqual([]);
    expect(created[0].total_price).toBe(sum);
  });

  it('⭐ yetkazish narxi ham shunday o`qiladi; qat`iy (CRM) rejimda ham', async () => {
    const { created } = await runFull(
      { ...VALID, total_price: '150 000', delivery_price: '30 000' },
      { strict: true },
    );

    expect(created[0].total_price).toBe(180000);
  });

  it('yetkazish narxi ham tekshiriladi', async () => {
    const { res } = await runFull({ ...VALID, delivery_price: 'tekin' });
    expect(res.data.skipped[0]).toMatchObject({ reason: 'price_invalid' });
  });

  it("bo'sh yoki yo'q narx 0 — bu QONUNIY holat", async () => {
    // Bepul yoki oldindan to'langan posilka.
    const dto = await run({ id: 'X1', phone: '+998901112233' });
    expect(dto.total_price).toBe(0);
  });

  it("satrdagi to'g'ri son qabul qilinadi", async () => {
    const dto = await run({ ...VALID, total_price: '150000' });
    expect(dto.total_price).toBe(150000);
  });

  it('⭐ QAT`IY rejimda narx BERILGAN bo`lishi shart', async () => {
    /**
     * Kalit mos kelmasa `undefined` → 0 bo'lib ketardi, ya'ni COD 0:
     * kuryer puldan qaytardi va hech kim sababini bilmasdi. CRM yo'lida
     * bunga yo'l qo'yilmaydi.
     */
    const { res, created } = await runFull(
      { id: 'X1', phone: '+998901112233' },
      { strict: true },
    );

    expect(created).toHaveLength(0);
    expect(res.data.skipped[0]).toMatchObject({ reason: 'price_missing' });
  });
});

describe("⭐ TUMAN — aniqlanmasa buyurtma YARATILMAYDI (zaxira yo'q)", () => {
  /**
   * Ega 2026-11-25: «bundan keyin bunday muammo kelib chiqmasin». Ilgari oddiy
   * rejimda zaxira tuman qo'yilardi — posilka jimgina begona viloyat
   * pochtasiga ketardi.
   */
  it.each([undefined, { strict: true }])('rejim: %p', async (options) => {
    rmqSend.mockClear();
    const { res, created } = await runFull(VALID, options, (svcObj) => {
      svcObj.lookup.resolveExternalDistrict = jest.fn().mockResolvedValue(null);
    });
    expect(created).toHaveLength(0);
    expect(res.data.skipped[0]).toMatchObject({
      external_id: 'X1',
      reason: 'district_unresolved',
    });
    // Yetim mijoz qolmaydi.
    expect(rmqSend).not.toHaveBeenCalled();
  });

  it("bitta yaroqsiz qator partiyani to'xtatmaydi", async () => {
    const { s, created } = svc();
    s.lookup.resolveExternalDistrict = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: '12', sato_code: null });
    const res = await (s as any).receiveExternalOrders({
      integration_id: '5',
      orders: [VALID, { ...VALID, id: 'X2' }],
    });
    expect(created).toHaveLength(1);
    expect(res.data.skipped).toHaveLength(1);
  });
});

describe("⭐ SKAN TOKENI — to'qnashuv darvozani zaharlaydi", () => {
  /**
   * ADVERSARIAL TOPILMA. `qr_code_field` ATAYLAB qoladi: tashqi sayt o'z
   * shtrix-kodini posilkaga bosib chiqaradi va pochta AYNI o'sha kodni
   * skaner qiladi. Lekin token skanerlab qabul qilish darvozasining
   * KALITI — dublikat bo'lsa skanerlash BOSHQA buyurtmaga tushib ketardi.
   */
  it('mavjud token bilan buyurtma yaratilmaydi', async () => {
    const { res, created } = await runFull(
      { ...VALID, qr_code: 'TOKEN-1' },
      undefined,
      (svcObj) => {
        // Dublikat tekshiruvi `null`, token tekshiruvi esa mavjud qator.
        svcObj.orderRepo.findOne = jest.fn((q: any) =>
          q?.where?.qr_code_token ? { id: '99' } : null,
        );
      },
    );

    expect(created).toHaveLength(0);
    expect(res.data.skipped[0]).toMatchObject({ reason: 'qr_code_conflict' });
  });

  it('token berilmasa o`zimiz yasaymiz', async () => {
    const dto = await run(VALID);
    expect(String(dto.qr_code_token ?? '').length).toBeGreaterThan(0);
  });
});

describe('⭐ CRM ulagichi — `normalized` rejim (amoCRM / Bitrix24, 2026-12-06)', () => {
  /**
   * Ulagich bitimni O'ZI xaritalab sukut kalitlarida yuboradi. Ulanishda
   * eski (umumiy CRM / sayt) `field_mapping` qolgan bo'lsa ham u QO'LLANMAYDI
   * — aks holda `phone_field: 'data.tel'` kabi yo'l bo'sh o'qilib, bitim
   * «telefon yo'q» deb tashlanardi.
   */
  const withMapping = (svcObj: any) => {
    svcObj.lookup.getIntegrationById.mockResolvedValue({
      id: '5',
      slug: 'mebel-amo',
      market_id: '500',
      is_active: true,
      field_mapping: { phone_field: 'data.tel', customer_name_field: 'x.y' },
    });
  };
  const CRM_ORDER = {
    id: '20431',
    full_name: 'Dilnoza Karimova',
    phone: '+998901234567',
    address: 'Chilonzor 7-kvartal',
    district: '12',
    total_price: 250000,
    items: [{ name: 'Divan', quantity: 1 }],
  };

  it('`normalized: true` — `field_mapping` e`tiborsiz, sukut kalitlari o`qiladi', async () => {
    const { res, created } = await runFull(
      CRM_ORDER,
      { strict: true, normalized: true } as any,
      withMapping,
    );
    expect(res.data.skipped).toEqual([]);
    expect(created[0]).toMatchObject({
      external_id: '20431',
      operator: 'external_mebel-amo',
      total_price: 250000,
      district_id: '12',
      items: [{ product_id: null, product_name: 'Divan', quantity: 1 }],
    });
  });

  it('`normalized` siz — avvalgidek ulanish xaritasi qo`llanadi', async () => {
    const { res, created } = await runFull(
      CRM_ORDER,
      { strict: true },
      withMapping,
    );
    expect(created).toHaveLength(0);
    expect(res.data.skipped).toEqual([
      { external_id: '20431', reason: 'phone_missing' },
    ]);
  });
});
