import { FindOperator } from 'typeorm';
import {
  CarrierActivityService,
  noResultAlertMessage,
} from './carrier-activity.service';

/**
 * CARRIER API FAOLLIGI (2026-12-03): jurnal yozish hech qachon throw
 * qilmaydi va shaxsiy ma'lumot yozmaydi; faollik hisoblagichlari; «skan bor,
 * natija yo'q» — akkaunt uchun kuniga BITTA Telegram; 7 kunlik tozalash.
 */

type Chain = Record<string, jest.Mock> & { getRawMany: jest.Mock };

function selectChain(rows: unknown[]): Chain {
  const chain = {} as Chain;
  for (const m of [
    'select',
    'addSelect',
    'where',
    'andWhere',
    'setParameter',
    'groupBy',
  ]) {
    chain[m] = jest.fn(() => chain);
  }
  chain.getRawMany = jest.fn(() => Promise.resolve(rows));
  return chain;
}

function updateChain(affected: number | (() => number)) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['update', 'set', 'where', 'andWhere']) {
    chain[m] = jest.fn(() => chain);
  }
  chain.execute = jest.fn(() =>
    Promise.resolve({
      affected: typeof affected === 'function' ? affected() : affected,
    }),
  );
  return chain;
}

const ACCOUNT = {
  id: '1',
  name: 'Toshkent Pochta',
  is_active: true,
  no_result_alert_on: null as string | null,
};

function makeService(
  opts: {
    rawRows?: unknown[];
    account?: unknown;
    accounts?: unknown[];
    claim?: number | (() => number);
    configured?: boolean;
    sent?: boolean;
    insertError?: Error;
  } = {},
) {
  const queries: Chain[] = [];
  const logRepo = {
    insert: jest.fn(() =>
      opts.insertError
        ? Promise.reject(opts.insertError)
        : Promise.resolve({ identifiers: [{ id: '1' }] }),
    ),
    findAndCount: jest.fn(() => Promise.resolve([[], 0])),
    find: jest.fn(() => Promise.resolve([])),
    delete: jest.fn(() => Promise.resolve({ affected: 0 })),
    createQueryBuilder: jest.fn(() => {
      const chain = selectChain(opts.rawRows ?? []);
      queries.push(chain);
      return chain;
    }),
  };
  const updates: Array<Record<string, jest.Mock>> = [];
  const carrierRepo = {
    findOne: jest.fn(() =>
      Promise.resolve('account' in opts ? opts.account : { ...ACCOUNT }),
    ),
    find: jest.fn(() => Promise.resolve(opts.accounts ?? [{ ...ACCOUNT }])),
    createQueryBuilder: jest.fn(() => {
      const chain = updateChain(updates.length === 0 ? (opts.claim ?? 1) : 1);
      updates.push(chain);
      return chain;
    }),
  };
  const notifier = {
    isConfigured: jest.fn(() => opts.configured ?? true),
    send: jest.fn(() => Promise.resolve(opts.sent ?? true)),
  };
  const svc = new CarrierActivityService(
    logRepo as never,
    carrierRepo as never,
    notifier as never,
  );
  return { svc, logRepo, carrierRepo, notifier, queries, updates };
}

const rpcStatus = async (p: Promise<unknown>) => {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { getError?: () => { statusCode?: number } }).getError?.()
      ?.statusCode;
  }
};

const NOW = new Date('2026-12-03T10:00:00.000Z');

describe('CarrierActivityService.record', () => {
  const event = (over: Record<string, unknown> = {}) => ({
    carrier_account_id: '1',
    kind: 'status',
    method: 'post',
    path: '/orderstatus/update?x=1',
    status_code: 400,
    error_code: null,
    message: "status qiymati noma'lum: delivered, mijoz +998 90 123 45 67",
    duration_ms: 182.4,
    at: '2026-12-03T09:59:58.000Z',
    ...over,
  });

  it('⭐ yaroqli hodisa — bitta INSERT, telefon yashirin, query tashlangan', async () => {
    const { svc, logRepo } = makeService();
    await expect(svc.record(event(), NOW)).resolves.toBe(true);
    expect(logRepo.insert).toHaveBeenCalledTimes(1);
    expect(logRepo.insert).toHaveBeenCalledWith({
      carrier_account_id: '1',
      kind: 'status',
      method: 'POST',
      path: '/orderstatus/update',
      status_code: 400,
      error_code: null,
      message: "status qiymati noma'lum: delivered, mijoz ***",
      duration_ms: 182,
      createdAt: new Date('2026-12-03T09:59:58.000Z'),
    });
  });

  it('kind yo‘q/noma’lum — yo‘ldan; vaqt juda uzoq — integration vaqti', async () => {
    const { svc, logRepo } = makeService();
    await svc.record(
      event({
        kind: 'hack',
        path: '/qrorder/find',
        at: '2020-01-01T00:00:00Z',
      }),
      NOW,
    );
    expect(logRepo.insert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'qr', createdAt: NOW }),
    );
  });

  it('⭐ yaroqsiz hodisa (id / kod / metod) — yozilmaydi, throw yo‘q', async () => {
    const { svc, logRepo } = makeService();
    for (const bad of [
      event({ carrier_account_id: 'abc' }),
      event({ carrier_account_id: '0' }),
      event({ status_code: 99 }),
      event({ status_code: 'x' }),
      event({ method: 'DROP TABLE' }),
      null,
      'x',
    ]) {
      await expect(svc.record(bad, NOW)).resolves.toBe(false);
    }
    expect(logRepo.insert).not.toHaveBeenCalled();
  });

  it('⭐ noma’lum akkaunt (FK 23503) va DB xatosi — false, throw YO‘Q', async () => {
    const fk = makeService({
      insertError: Object.assign(new Error('fk'), { code: '23503' }),
    });
    await expect(fk.svc.record(event(), NOW)).resolves.toBe(false);
    const down = makeService({ insertError: new Error('connection reset') });
    await expect(down.svc.record(event(), NOW)).resolves.toBe(false);
  });
});

describe('CarrierActivityService.listRequests', () => {
  it('⭐ sahifa, faqat xatolar (≥ 400), kind; eng yangisi birinchi', async () => {
    const { svc, logRepo } = makeService();
    logRepo.findAndCount.mockResolvedValueOnce([
      [
        {
          id: '5',
          kind: 'status',
          method: 'POST',
          path: '/orderstatus/update',
          status_code: 400,
          error_code: null,
          message: 'x',
          duration_ms: 3,
          createdAt: new Date('2026-12-03T09:00:00Z'),
        },
      ],
      51,
    ] as never);
    const res = (await svc.listRequests({
      id: '1',
      page: '2',
      limit: '50',
      only_errors: 'true',
      kind: 'status',
    })) as { data: { items: unknown[]; meta: unknown } };
    const [query] = logRepo.findAndCount.mock.calls[0] as unknown as [
      {
        where: Record<string, unknown>;
        order: unknown;
        skip: number;
        take: number;
      },
    ];
    expect(query.where.carrier_account_id).toBe('1');
    expect(query.where.kind).toBe('status');
    const op = query.where.status_code as FindOperator<number>;
    expect(op.type).toBe('moreThanOrEqual');
    expect(op.value).toBe(400);
    expect(query.order).toEqual({ createdAt: 'DESC', id: 'DESC' });
    expect(query.skip).toBe(50);
    expect(query.take).toBe(50);
    expect(res.data.meta).toEqual({
      page: 2,
      limit: 50,
      total: 51,
      totalPages: 2,
    });
    expect(res.data.items[0]).toMatchObject({
      id: '5',
      createdAt: '2026-12-03T09:00:00.000Z',
    });
  });

  it('yaroqsiz filtr — 400; akkaunt yo‘q — 404', async () => {
    const { svc } = makeService();
    expect(await rpcStatus(svc.listRequests({ id: '1', kind: 'hack' }))).toBe(
      400,
    );
    expect(await rpcStatus(svc.listRequests({ id: '1', limit: '500' }))).toBe(
      400,
    );
    expect(
      await rpcStatus(svc.listRequests({ id: '1', only_errors: 'maybe' })),
    ).toBe(400);
    expect(await rpcStatus(svc.listRequests({ id: 'x' }))).toBe(400);
    const missing = makeService({ account: null });
    expect(await rpcStatus(missing.svc.listRequests({ id: '9' }))).toBe(404);
  });
});

describe('CarrierActivityService.activity', () => {
  it('⭐ har tur bo‘yicha 24s/7k soni, xatolar, oxirgi vaqt; jami; «natija yo‘q»', async () => {
    const { svc, queries } = makeService({
      rawRows: [
        {
          kind: 'qr',
          count_24h: '163',
          count_7d: '901',
          errors_24h: '2',
          errors_7d: '4',
          last_request_at: new Date('2026-12-03T09:52:08Z'),
        },
        {
          kind: 'token',
          count_24h: '3',
          count_7d: '20',
          errors_24h: '1',
          errors_7d: '1',
          last_request_at: '2026-12-03T04:12:03Z',
        },
      ],
    });
    const res = (await svc.activity({ id: '1' }, NOW)) as {
      data: Record<string, any>;
    };
    const d = res.data;
    expect(Object.keys(d.kinds).sort()).toEqual(
      [
        'cashbox',
        'debt',
        'orders',
        'other',
        'payment',
        'ping',
        'qr',
        'returns',
        'scan',
        'status',
        'token',
      ].sort(),
    );
    expect(d.kinds.qr).toEqual({
      count_24h: 163,
      count_7d: 901,
      errors_24h: 2,
      errors_7d: 4,
      last_request_at: '2026-12-03T09:52:08.000Z',
    });
    expect(d.kinds.status).toEqual({
      count_24h: 0,
      count_7d: 0,
      errors_24h: 0,
      errors_7d: 0,
      last_request_at: null,
    });
    expect(d.total).toEqual({
      count_24h: 166,
      count_7d: 921,
      errors_24h: 3,
      errors_7d: 5,
      last_request_at: '2026-12-03T09:52:08.000Z',
    });
    expect(d.no_result_alert).toBe(true);
    expect(d.window.since_24h).toBe('2026-12-02T10:00:00.000Z');
    expect(d.window.since_7d).toBe('2026-11-26T10:00:00.000Z');
    // So'rov faqat shu akkaunt va 7 kun bilan cheklangan.
    expect(queries[0].where).toHaveBeenCalledWith(
      '"l"."carrier_account_id" = :id',
      { id: '1' },
    );
  });

  it('natija bor — ogohlantirish yo‘q', async () => {
    const { svc } = makeService({
      rawRows: [
        {
          kind: 'qr',
          count_24h: '5',
          count_7d: '5',
          errors_24h: '0',
          errors_7d: '0',
          last_request_at: null,
        },
        {
          kind: 'status',
          count_24h: '1',
          count_7d: '1',
          errors_24h: '0',
          errors_7d: '0',
          last_request_at: null,
        },
      ],
    });
    const res = (await svc.activity({ id: '1' }, NOW)) as {
      data: { no_result_alert: boolean };
    };
    expect(res.data.no_result_alert).toBe(false);
  });
});

describe('CarrierActivityService.alertNoResults — kuniga bitta', () => {
  const candidate = [{ carrier_account_id: '1', scans: '163', results: '0' }];

  it('⭐ skan bor, natija yo‘q → band qilinadi va BITTA xabar (sirsiz)', async () => {
    const { svc, notifier, updates } = makeService({ rawRows: candidate });
    const res = await svc.alertNoResults(NOW);
    expect(res).toEqual({ candidates: 1, alerted: ['1'] });
    expect(notifier.send).toHaveBeenCalledTimes(1);
    const [message] = notifier.send.mock.calls[0] as unknown as [string];
    expect(message).toContain('Toshkent Pochta (#1)');
    expect(message).toContain('163 ta posilka olish');
    expect(message).not.toMatch(/elc_|api_key|token/i);
    // Toshkent kuni bilan band qilinadi, updatedAt o'zgarmaydi.
    expect(updates[0].set).toHaveBeenCalledWith(
      expect.objectContaining({ no_result_alert_on: '2026-12-03' }),
    );
  });

  it('⭐ bugun allaqachon yuborilgan — xabar yo‘q; boshqa replika band qilgan — xabar yo‘q', async () => {
    const sentToday = makeService({
      rawRows: candidate,
      accounts: [{ ...ACCOUNT, no_result_alert_on: '2026-12-03' }],
    });
    await expect(sentToday.svc.alertNoResults(NOW)).resolves.toEqual({
      candidates: 1,
      alerted: [],
    });
    expect(sentToday.notifier.send).not.toHaveBeenCalled();
    expect(sentToday.updates).toHaveLength(0);

    const raced = makeService({ rawRows: candidate, claim: 0 });
    await expect(raced.svc.alertNoResults(NOW)).resolves.toEqual({
      candidates: 1,
      alerted: [],
    });
    expect(raced.notifier.send).not.toHaveBeenCalled();
  });

  it('kecha yuborilgan — bugun yana (yangi kun)', async () => {
    const { svc, notifier } = makeService({
      rawRows: candidate,
      accounts: [{ ...ACCOUNT, no_result_alert_on: '2026-12-02' }],
    });
    await svc.alertNoResults(NOW);
    expect(notifier.send).toHaveBeenCalledTimes(1);
  });

  it('yuborib bo‘lmadi — belgi qaytariladi (keyingi soatda yana urinadi)', async () => {
    const { svc, updates } = makeService({ rawRows: candidate, sent: false });
    await expect(svc.alertNoResults(NOW)).resolves.toEqual({
      candidates: 1,
      alerted: [],
    });
    expect(updates).toHaveLength(2);
    expect(updates[1].set).toHaveBeenCalledWith(
      expect.objectContaining({ no_result_alert_on: null }),
    );
  });

  it('natija bor / skan yo‘q / faol emas — xabar yo‘q; guruh sozlanmagan — bazaga bormaydi', async () => {
    const fine = makeService({
      rawRows: [
        { carrier_account_id: '1', scans: '10', results: '1' },
        { carrier_account_id: '2', scans: '0', results: '0' },
      ],
    });
    await expect(fine.svc.alertNoResults(NOW)).resolves.toEqual({
      candidates: 0,
      alerted: [],
    });
    const inactive = makeService({ rawRows: candidate, accounts: [] });
    await expect(inactive.svc.alertNoResults(NOW)).resolves.toEqual({
      candidates: 1,
      alerted: [],
    });
    expect(inactive.notifier.send).not.toHaveBeenCalled();

    const off = makeService({ rawRows: candidate, configured: false });
    await expect(off.svc.alertNoResults(NOW)).resolves.toMatchObject({
      skipped: 'not_configured',
    });
    expect(off.logRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('xabar matni o‘zbekcha, yo‘riqli', () => {
    expect(
      noResultAlertMessage({ id: '1', name: 'Toshkent Pochta', scans: 163 }),
    ).toContain('POST /orderstatus/update');
  });
});

describe('CarrierActivityService.purgeExpired', () => {
  it('⭐ 7 kundan eski — partiyalab o‘chiriladi', async () => {
    const { svc, logRepo } = makeService();
    const batch = Array.from({ length: 5000 }, (_, i) => ({
      id: String(i + 1),
    }));
    logRepo.find
      .mockResolvedValueOnce(batch as never)
      .mockResolvedValueOnce([{ id: '5001' }] as never);
    logRepo.delete
      .mockResolvedValueOnce({ affected: 5000 })
      .mockResolvedValueOnce({ affected: 1 });
    await expect(svc.purgeExpired(NOW)).resolves.toBe(5001);
    expect(logRepo.delete).toHaveBeenCalledTimes(2);
    const [query] = logRepo.find.mock.calls[0] as unknown as [
      { where: { createdAt: FindOperator<Date> }; take: number },
    ];
    expect(query.where.createdAt.type).toBe('lessThan');
    expect(query.where.createdAt.value).toEqual(
      new Date('2026-11-26T10:00:00.000Z'),
    );
    expect(query.take).toBe(5000);
  });
});
