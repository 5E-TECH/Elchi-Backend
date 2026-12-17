jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return { ...actual, rmqSend: jest.fn() };
});

import { Order_status, rmqSend as rmqSendFn } from '@app/common';
import { OrderLifecycleService } from './order-lifecycle.service';
import {
  classifyDuplicate,
  EXTERNAL_IMPORT_BUSY_MESSAGE,
  normalizeDuplicateCheckItems,
  toPhoneMatch,
  type DuplicateCandidateRow,
} from './external-duplicate-check';

const rmqSend = rmqSendFn as unknown as jest.Mock;
type Row = Record<string, any>;

/**
 * SAYT SKANIDA DUBLIKAT (2026-12-17, ega shikoyati): qabul qilingan posilka
 * qayta skanerlansa ekran «qo'shildi» derdi. Tekshiruv QR / sayt ID / telefon
 * bo'yicha bazaga qaraydi; import esa bir sayt uchun qulf ostida.
 */

const CTX = { operator: 'external_adosh', marketId: '500' };
const row = (
  over: Partial<DuplicateCandidateRow> = {},
): DuplicateCandidateRow => ({
  id: '101',
  status: Order_status.NEW,
  market_id: '500',
  operator: 'external_adosh',
  external_id: 'X1',
  qr_code_token: 'QR-1',
  createdAt: '2026-12-17T09:00:00.000Z',
  ...over,
});

describe('classifyDuplicate — hukm', () => {
  it('bazada yo`q → ok', () => {
    expect(classifyDuplicate([], CTX)).toEqual({ verdict: 'ok', row: null });
  });

  it('shu saytdan yaratilgan, qabul qilinmagan → pending', () => {
    expect(classifyDuplicate([row()], CTX).verdict).toBe('pending');
  });

  it.each([
    Order_status.RECEIVED,
    Order_status.ON_THE_ROAD,
    Order_status.WAITING,
    Order_status.SOLD,
    Order_status.PAID,
  ])('Q1: %s → received (to`siladi)', (status) => {
    expect(classifyDuplicate([row({ status })], CTX).verdict).toBe('received');
  });

  it.each([
    Order_status.CANCELLED,
    Order_status.CANCELLED_SENT,
    Order_status.RETURNED_TO_MARKET,
  ])('Q3: %s → cancelled', (status) => {
    expect(classifyDuplicate([row({ status })], CTX).verdict).toBe('cancelled');
  });

  it('faol buyurtma bekor qilinganidan ustun', () => {
    const result = classifyDuplicate(
      [
        row({
          id: '1',
          status: Order_status.CANCELLED_SENT,
          createdAt: '2026-12-17T10:00:00Z',
        }),
        row({
          id: '2',
          status: Order_status.RECEIVED,
          createdAt: '2026-12-10T10:00:00Z',
        }),
      ],
      CTX,
    );
    expect(result).toMatchObject({ verdict: 'received', row: { id: '2' } });
  });

  it('QR boshqa sayt / marketda → qr_taken', () => {
    expect(
      classifyDuplicate([row({ operator: 'external_alion' })], CTX).verdict,
    ).toBe('qr_taken');
    expect(classifyDuplicate([row({ market_id: '777' })], CTX).verdict).toBe(
      'qr_taken',
    );
  });

  it('shu sayt qatori begonasidan ustun', () => {
    const result = classifyDuplicate(
      [row({ id: '9', operator: 'external_alion' }), row({ id: '3' })],
      CTX,
    );
    expect(result).toMatchObject({ verdict: 'pending', row: { id: '3' } });
  });
});

describe('toPhoneMatch / normalizeDuplicateCheckItems', () => {
  it('mahsulot nomi katta-kichik harf va bo`shliqqa qaramay solishtiriladi', () => {
    const match = toPhoneMatch(
      {
        id: '42',
        status: Order_status.NEW,
        createdAt: '2026-12-16T08:00:00Z',
        items: [{ product_name: '  Krem   50 ML ', quantity: 2 }],
      },
      ['krem 50 ml'],
    );
    expect(match).toMatchObject({
      id: '42',
      order_number: expect.stringMatching(/42/),
      same_products: true,
      items: [{ name: 'Krem   50 ML', quantity: 2 }],
    });
    expect(
      toPhoneMatch({ id: '42', status: 'new', createdAt: '', items: [] }, ['x'])
        .same_products,
    ).toBe(false);
  });

  it('kalitsiz qator tashlanadi, satrlar kesiladi', () => {
    expect(
      normalizeDuplicateCheckItems([
        {
          key: ' a ',
          qr_code: ' QR ',
          external_id: 7,
          product_names: [' P ', ''],
        },
        { qr_code: 'no-key' },
        null,
      ]),
    ).toEqual([
      {
        key: 'a',
        qr_code: 'QR',
        external_id: '7',
        phone: null,
        product_names: ['P'],
      },
    ]);
  });
});

function svc(
  opts: { byQr?: Row[]; byExternalId?: Row[]; phoneRows?: Row[] } = {},
) {
  rmqSend.mockReset();
  const find = jest.fn((args: Row) => {
    if (args.where?.qr_code_token) return Promise.resolve(opts.byQr ?? []);
    if (args.where?.external_id)
      return Promise.resolve(opts.byExternalId ?? []);
    if (args.where?.customer_id) return Promise.resolve(opts.phoneRows ?? []);
    return Promise.resolve([]);
  });
  const trackingFind = jest.fn().mockResolvedValue([
    {
      order_id: '101',
      created_at: new Date('2026-12-17T09:05:00Z'),
      changed_by: '77',
    },
    {
      order_id: '101',
      created_at: new Date('2026-12-17T11:00:00Z'),
      changed_by: '78',
    },
  ]);
  const s = Object.create(OrderLifecycleService.prototype) as Row;
  Object.assign(s, {
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    orderRepo: { find },
    orderTrackingRepo: { find: trackingFind },
    identityClient: {},
    lookup: {
      getIntegrationById: jest.fn().mockResolvedValue({
        id: '5',
        slug: 'adosh',
        market_id: '500',
        is_active: true,
      }),
    },
    badRequest: (m: string) => {
      throw Object.assign(new Error(m), { statusCode: 400 });
    },
  });
  return { s, find, trackingFind };
}

describe('checkExternalDuplicates', () => {
  it('⭐ qabul qilingan QR qayta skanerlansa: received, EL raqami, kim va qachon', async () => {
    const { s } = svc({ byQr: [row({ status: Order_status.RECEIVED })] });
    rmqSend.mockImplementation((_c, pattern) =>
      pattern.cmd === 'identity.user.find_by_ids'
        ? Promise.resolve({ data: [{ id: 77, name: 'Dilshod' }] })
        : Promise.resolve({ data: [] }),
    );

    const res = await s.checkExternalDuplicates({
      integration_id: '5',
      items: [
        { key: 'k1', qr_code: 'QR-1', external_id: 'X1', phone: '901112233' },
      ],
    });

    expect(res.data.items).toEqual([
      {
        key: 'k1',
        verdict: 'received',
        match: expect.objectContaining({
          id: '101',
          order_number: expect.stringMatching(/101/),
          status: Order_status.RECEIVED,
          same_source: true,
          received_at: '2026-12-17T09:05:00.000Z',
          received_by: 'Dilshod',
        }),
        phone_matches: [],
      },
    ]);
    // Topilgan buyurtma uchun telefon qidirilmaydi.
    expect(rmqSend).not.toHaveBeenCalledWith(
      expect.anything(),
      { cmd: 'identity.customer.search' },
      expect.anything(),
      expect.anything(),
    );
  });

  it('sayt ID faqat shu sayt operatori bilan qidiriladi', async () => {
    const { s, find } = svc();
    rmqSend.mockResolvedValue({ data: [] });
    await s.checkExternalDuplicates({
      integration_id: '5',
      items: [{ key: 'k', external_id: 'X1' }],
    });
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          operator: 'external_adosh',
          isDeleted: false,
        }),
      }),
    );
  });

  it('Q2: yangi QR — shu marketdagi shu telefonli faol buyurtmalar, 7 kun, ≤ 5', async () => {
    const { s, find } = svc({
      phoneRows: [
        {
          id: '55',
          status: Order_status.ON_THE_ROAD,
          createdAt: new Date('2026-12-15T10:00:00Z'),
          items: [{ product_name: 'Soat', quantity: 1 }],
        },
      ],
    });
    rmqSend.mockResolvedValue({ data: [{ id: 9 }, { id: '10' }] });

    const res = await s.checkExternalDuplicates({
      integration_id: '5',
      items: [
        {
          key: 'k',
          qr_code: 'NEW-QR',
          phone: '0901112233',
          product_names: ['soat'],
        },
      ],
    });

    expect(rmqSend).toHaveBeenCalledWith(
      {},
      { cmd: 'identity.customer.search' },
      { search: '+998901112233', limit: 50 },
      expect.anything(),
    );
    const phoneQuery = find.mock.calls.find(
      ([a]) => a.where?.customer_id,
    )?.[0] as Row;
    expect(phoneQuery).toMatchObject({
      where: { market_id: '500', isDeleted: false },
      take: 5,
    });
    expect(phoneQuery.where.status.value).toEqual([
      Order_status.NEW,
      Order_status.RECEIVED,
      Order_status.ON_THE_ROAD,
      Order_status.WAITING,
      Order_status.WAITING_CUSTOMER,
    ]);
    const since = phoneQuery.where.createdAt.value as Date;
    expect(Date.now() - since.getTime()).toBeGreaterThan(6.9 * 86_400_000);
    expect(Date.now() - since.getTime()).toBeLessThan(7.1 * 86_400_000);

    expect(res.data.items[0]).toMatchObject({
      verdict: 'ok',
      match: null,
      phone_matches: [{ id: '55', same_products: true }],
    });
  });

  it('identity ishlamasa telefon tekshiruvi bo`sh — skan to`xtamaydi', async () => {
    const { s } = svc();
    rmqSend.mockRejectedValue(new Error('timeout'));
    const res = await s.checkExternalDuplicates({
      integration_id: '5',
      items: [{ key: 'k', qr_code: 'Q', phone: '+998901112233' }],
    });
    expect(res.data.items[0]).toMatchObject({
      verdict: 'ok',
      phone_matches: [],
    });
  });

  it('bo`sh yoki 50 dan ko`p — 400', async () => {
    const { s } = svc();
    await expect(
      s.checkExternalDuplicates({ integration_id: '5', items: [] }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      s.checkExternalDuplicates({
        integration_id: '5',
        items: Array.from({ length: 51 }, (_, i) => ({ key: `k${i}` })),
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('receiveExternalOrders — bir sayt importi qulf ostida', () => {
  function locked(results: boolean[]) {
    const calls: string[] = [];
    const runner = {
      connect: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      query: jest.fn<Promise<unknown>, [string, unknown[]?]>((sql) => {
        if (sql.includes('pg_try_advisory_lock')) {
          calls.push('try');
          return Promise.resolve([{ ok: results.shift() ?? false }]);
        }
        calls.push('unlock');
        return Promise.resolve([{ pg_advisory_unlock: true }]);
      }),
    };
    const s = Object.create(OrderLifecycleService.prototype) as Row;
    Object.assign(s, {
      logger: { warn: jest.fn() },
      dataSource: { createQueryRunner: () => runner },
      receiveExternalOrdersUnlocked: jest.fn(() => {
        calls.push('work');
        return Promise.resolve({ statusCode: 201 });
      }),
    });
    return { s, runner, calls };
  }

  it('qulf olinadi → import → qulf bo`shatiladi, kalit sayt bo`yicha', async () => {
    const { s, runner, calls } = locked([true]);
    await expect(
      s.receiveExternalOrders({ integration_id: '5', orders: [{}] }),
    ).resolves.toEqual({ statusCode: 201 });
    expect(calls).toEqual(['try', 'work', 'unlock']);
    expect(runner.query.mock.calls[0][1]).toEqual(['order:external_import:5']);
    expect(runner.release).toHaveBeenCalled();
  });

  it('import yiqilsa ham qulf bo`shatiladi', async () => {
    const { s, runner, calls } = locked([true]);
    s.receiveExternalOrdersUnlocked.mockRejectedValue(new Error('boom'));
    await expect(
      s.receiveExternalOrders({ integration_id: '5', orders: [{}] }),
    ).rejects.toThrow('boom');
    expect(calls).toEqual(['try', 'unlock']);
    expect(runner.release).toHaveBeenCalled();
  });

  it('band bo`lsa kutadi, so`ng oladi', async () => {
    const { s, calls } = locked([false, true]);
    await s.receiveExternalOrders({ integration_id: '5', orders: [{}] });
    expect(calls).toEqual(['try', 'try', 'work', 'unlock']);
  });

  it('kutish chegarasidan oshsa — 409, import ishlamaydi', async () => {
    const { s, runner } = locked([]);
    const now = jest.spyOn(Date, 'now');
    let t = 1_000_000;
    now.mockImplementation(() => (t += 5000));
    try {
      await expect(
        s.receiveExternalOrders({ integration_id: '5', orders: [{}] }),
      ).rejects.toMatchObject({
        error: { statusCode: 409, message: EXTERNAL_IMPORT_BUSY_MESSAGE },
      });
    } finally {
      now.mockRestore();
    }
    expect(s.receiveExternalOrdersUnlocked).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalled();
  });
});
