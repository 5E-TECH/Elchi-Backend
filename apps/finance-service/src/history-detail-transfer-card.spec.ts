import { of } from 'rxjs';
import {
  Cashbox_type,
  Operation_type,
  PaymentMethod,
  Source_type,
} from '@app/common';
import { FinanceServiceService } from './finance-service.service';

/**
 * (2026-12-21, Dilshod) «A degan marketga Humo kartadan 5 000 000 o'tkazma
 * qildim — tarixdagi −5 000 000 ni bosganda qaysi kartadan o'tkazilgani ham
 * chiqsin», «Superadmin bn admin ga ko'rinsin».
 *
 * `GET /finance/history/:id` + `include_transfer_card` (gateway faqat SA /
 * admin uchun yoqadi): kuryer / market kassasi qatorida `card` — o'sha
 * o'tkazmaning (`transfer_id`) MAIN qatoridagi karta, `card_leg` — o'sha MAIN
 * qator `{ id, operation_type }`. KRN902pg «Karta» filtri bilan bir qoida.
 */
describe('history detail — kuryer / market qatorida o`tkazmaning HQ kartasi (card + card_leg)', () => {
  const T = '3a316857-0000-4000-8000-000000000001';
  const MAIN = { id: '1', user_id: '0', cashbox_type: Cashbox_type.MAIN };
  const MARKET = {
    id: '9',
    user_id: '629',
    cashbox_type: Cashbox_type.FOR_MARKET,
  };
  const COURIER = {
    id: '12',
    user_id: '681',
    cashbox_type: Cashbox_type.FOR_COURIER,
  };
  const BRANCH = { id: '20', user_id: '6', cashbox_type: Cashbox_type.BRANCH };

  const cards: Record<string, Record<string, unknown>> = {
    '8': {
      id: '8',
      cashbox_id: '1',
      name: 'Humo',
      is_default: false,
      kind: 'virtual_card',
      bank_name: 'Kapitalbank',
      card_network: 'Humo',
      last4: '4821',
      holder_name: 'Elchi MCHJ',
      balance: 9_000_000,
    },
    'default:1': {
      id: '1',
      cashbox_id: '1',
      name: 'Asosiy karta',
      is_default: true,
      kind: null,
      bank_name: null,
      card_network: null,
      last4: null,
      holder_name: null,
      balance: 0,
    },
  };

  const HUMO = {
    id: '8',
    name: 'Humo',
    is_default: false,
    kind: 'virtual_card',
    bank_name: 'Kapitalbank',
    card_network: 'Humo',
    last4: '4821',
    holder_name: 'Elchi MCHJ',
  };

  type Row = Record<string, unknown>;
  type LegQuery = {
    where?: { transfer_id?: unknown };
    relations?: string[];
  };
  const isLegQuery = (query: LegQuery | undefined) =>
    typeof query?.where?.transfer_id === 'string' &&
    Array.isArray(query.relations) &&
    query.relations.includes('cashbox');

  const leg = (
    id: string,
    cashbox: Record<string, unknown>,
    extra: Row = {},
  ): Row => ({
    id,
    cashbox_id: cashbox.id,
    cashbox,
    source_type: Source_type.MARKET_PAYMENT,
    operation_type: Operation_type.EXPENSE,
    source_user_id: null,
    created_by: '1',
    amount: 5_000_000,
    payment_method: PaymentMethod.CLICK,
    card_id: null,
    transfer_id: T,
    transfer_source_user_id: null,
    isDeleted: false,
    ...extra,
  });

  /** HQ market A ga «Humo» (id 8) kartadan 5 000 000 o'tkazdi. */
  const mainPay = (extra: Row = {}) =>
    leg('418', MAIN, { card_id: '8', ...extra });
  const marketPay = (extra: Row = {}) => leg('419', MARKET, extra);

  const make = (
    history: Row,
    legs: Row[] | Error,
    options: { cards?: Record<string, unknown> | null } = {},
  ) => {
    const self = Object.create(FinanceServiceService.prototype) as Record<
      string,
      unknown
    >;
    self.historyRepo = {
      findOne: jest.fn().mockResolvedValue(history),
      query: jest.fn().mockResolvedValue([]),
    };
    self.identityClient = {
      send: jest.fn(() => of({ statusCode: 200, data: null })),
    };
    self.branchClient = {
      send: jest.fn(() => of({ statusCode: 200, data: null })),
    };
    const findOne = jest.fn(
      (
        _entity: unknown,
        query: { where: { id?: string; cashbox_id?: string } },
      ) => {
        const source = options.cards === undefined ? cards : options.cards;
        if (!source) return Promise.resolve(null);
        const key = query.where.id ?? `default:${query.where.cashbox_id}`;
        return Promise.resolve(source[key] ?? null);
      },
    );
    // Boshqa o'quvchilar (o'tkazma izi, tuzatishlar) ham `manager.find`
    // chaqiradi — ularga bo'sh ro'yxat; o'tkazma oyoqlari so'rovi
    // (`loadTransferLegs`: `transfer_id` + `relations: ['cashbox']`) — `legs`.
    const all = jest.fn((_entity: unknown, query: LegQuery) =>
      !isLegQuery(query)
        ? Promise.resolve([])
        : legs instanceof Error
          ? Promise.reject(legs)
          : Promise.resolve(legs),
    );
    const find = {
      get calls() {
        return all.mock.calls
          .map((call) => call[1])
          .filter((query) => isLegQuery(query));
      },
    };
    self.dataSource = { manager: { findOne, find: all } };
    const warn = jest.fn();
    self.logger = { warn };
    self.courierAcks = { flags: jest.fn().mockResolvedValue(new Map()) };
    return {
      service: self as unknown as FinanceServiceService,
      findOne,
      find,
      warn,
    };
  };

  type Detail = { data: Record<string, any> };
  const open = async (
    service: FinanceServiceService,
    id: string,
    include_transfer_card = true,
  ) =>
    (await service.findHistoryById(id, {
      include_transfer_card,
    })) as unknown as Detail;

  it('⭐ market kassasidagi −5 000 000 (HQ «Humo» kartadan to`lagan): card — Humo, card_leg — MAIN chiqim qatori', async () => {
    const market = marketPay();
    const { service, find, findOne } = make(market, [mainPay(), market]);

    const res = await open(service, '419');

    expect(res.data.card).toEqual(HUMO);
    expect(res.data.card_leg).toEqual({
      id: '418',
      operation_type: Operation_type.EXPENSE,
    });
    // O'tkazma oyoqlari — o'chirilmaganlari, `transfer_id` bo'yicha.
    expect(find.calls).toHaveLength(1);
    expect(find.calls[0]).toMatchObject({
      where: { transfer_id: T, isDeleted: false },
      relations: ['cashbox'],
    });
    expect(findOne.mock.calls[0][1]).toEqual({ where: { id: '8' } });
  });

  it('⭐ MAIN qator Asosiy kartadan (`card_id` null) — MAIN kassaning Asosiy kartasi (market kassasiniki EMAS)', async () => {
    const market = marketPay();
    const { service, findOne } = make(market, [
      mainPay({ card_id: null }),
      market,
    ]);

    const res = await open(service, '419');

    expect(res.data.card).toMatchObject({
      id: '1',
      name: 'Asosiy karta',
      is_default: true,
    });
    expect(findOne.mock.calls[0][1]).toEqual({
      where: { cashbox_id: '1', is_default: true, isDeleted: false },
    });
    expect(res.data.card_leg).toEqual({
      id: '418',
      operation_type: Operation_type.EXPENSE,
    });
  });

  it('Asosiy karta yozuvi yo`q — nomi bilan (`id: null`), xuddi Bosh kassa tafsilotidagidek', async () => {
    const market = marketPay();
    const { service } = make(market, [mainPay({ card_id: null }), market], {
      cards: null,
    });

    const res = await open(service, '419');

    expect(res.data.card).toEqual({
      id: null,
      name: 'Asosiy karta',
      is_default: true,
      kind: null,
      bank_name: null,
      card_network: null,
      last4: null,
      holder_name: null,
    });
  });

  it('⭐ kuryer HQ kartasiga topshirgan (kuryer qatori CHIQIM): card — qabul qilgan karta, card_leg.operation_type — income («Qaysi kartaga»)', async () => {
    const courier = leg('625', COURIER, {
      source_type: Source_type.COURIER_PAYMENT,
      amount: 300_000,
    });
    const receiver = leg('626', MAIN, {
      source_type: Source_type.COURIER_PAYMENT,
      operation_type: Operation_type.INCOME,
      card_id: '8',
      amount: 300_000,
    });
    const { service } = make(courier, [courier, receiver]);

    const res = await open(service, '625');

    expect(res.data.card).toEqual(HUMO);
    expect(res.data.card_leg).toEqual({
      id: '626',
      operation_type: Operation_type.INCOME,
    });
  });

  it('qaytarilgan market to`lovi (teskari oyoqlar yangi `transfer_id` da, MAIN kartani saqlaydi): card — Humo, card_leg — income', async () => {
    const R = '3a316857-0000-4000-8000-0000000000ff';
    const marketBack = leg('431', MARKET, {
      source_type: Source_type.PAYMENT_REVERSAL,
      operation_type: Operation_type.INCOME,
      transfer_id: R,
      reverses_history_id: '419',
    });
    const mainBack = leg('430', MAIN, {
      source_type: Source_type.PAYMENT_REVERSAL,
      operation_type: Operation_type.INCOME,
      transfer_id: R,
      reverses_history_id: '418',
      card_id: '8',
    });
    const { service, find } = make(marketBack, [mainBack, marketBack]);

    const res = await open(service, '431');

    expect(res.data.card).toEqual(HUMO);
    expect(res.data.card_leg).toEqual({
      id: '430',
      operation_type: Operation_type.INCOME,
    });
    expect(find.calls[0]).toMatchObject({
      where: { transfer_id: R },
    });
  });

  it('⭐ flag yo`q (menejer / registrator / kuryer / market) — card: null, card_leg kaliti yo`q, oyoqlar o`qilmaydi', async () => {
    const market = marketPay();
    const { service, find, findOne } = make(market, [mainPay(), market]);

    const res = await open(service, '419', false);

    expect(res.data.card).toBeNull();
    expect('card_leg' in res.data).toBe(false);
    expect(find.calls).toHaveLength(0);
    expect(findOne).not.toHaveBeenCalled();

    // Sukut (options umuman yo'q) — ham xuddi shunday.
    const bare = make(market, [mainPay(), market]);
    const res2 = (await bare.service.findHistoryById(
      '419',
    )) as unknown as Detail;
    expect(res2.data.card).toBeNull();
    expect('card_leg' in res2.data).toBe(false);
    expect(bare.find.calls).toHaveLength(0);
  });

  it('naqd market to`lovi — card: null, card_leg: null, oyoqlar o`qilmaydi', async () => {
    const market = marketPay({ payment_method: PaymentMethod.CASH });
    const { service, find } = make(market, [
      mainPay({ payment_method: PaymentMethod.CASH, card_id: null }),
      market,
    ]);

    const res = await open(service, '419');

    expect(res.data.card).toBeNull();
    expect(res.data.card_leg).toBeNull();
    expect(find.calls).toHaveLength(0);
  });

  it('«Marketga o`tkazma» (click_to_market, to`rt oyoq, ikki MAIN qator) — karta yo`q', async () => {
    const market = marketPay({ payment_method: PaymentMethod.CLICK_TO_MARKET });
    const { service, find } = make(market, [
      leg('97', MAIN, {
        payment_method: PaymentMethod.CLICK_TO_MARKET,
        operation_type: Operation_type.INCOME,
      }),
      leg('98', MAIN, { payment_method: PaymentMethod.CLICK_TO_MARKET }),
      market,
    ]);

    const res = await open(service, '419');

    expect(res.data.card).toBeNull();
    expect(res.data.card_leg).toBeNull();
    expect(find.calls).toHaveLength(0);
  });

  it('o`tkazmada MAIN qator yo`q (filial orqali) — karta yo`q', async () => {
    const market = marketPay();
    const { service, findOne } = make(market, [
      leg('500', BRANCH, { card_id: '8' }),
      market,
    ]);

    const res = await open(service, '419');

    expect(res.data.card).toBeNull();
    expect(res.data.card_leg).toBeNull();
    expect(findOne).not.toHaveBeenCalled();
  });

  it('ikki MAIN `click` qatori (noaniq guruh) — taxmin qilmaydi: karta yo`q', async () => {
    const market = marketPay();
    const { service, findOne } = make(market, [
      mainPay(),
      leg('420', MAIN, { card_id: '8' }),
      market,
    ]);

    const res = await open(service, '419');

    expect(res.data.card).toBeNull();
    expect(res.data.card_leg).toBeNull();
    expect(findOne).not.toHaveBeenCalled();
  });

  it('`transfer_id` siz eski market qatori — karta yo`q, oyoqlar o`qilmaydi', async () => {
    const market = marketPay({ transfer_id: null });
    const { service, find } = make(market, []);

    const res = await open(service, '419');

    expect(res.data.card).toBeNull();
    expect(res.data.card_leg).toBeNull();
    expect(find.calls).toHaveLength(0);
  });

  it('MAIN qatordagi nomli karta topilmadi (o`chirilgan yozuv) — karta yo`q (Bosh kassa tafsiloti bilan bir xil)', async () => {
    const market = marketPay();
    const { service } = make(market, [mainPay({ card_id: '77' }), market]);

    const res = await open(service, '419');

    expect(res.data.card).toBeNull();
    expect(res.data.card_leg).toBeNull();
  });

  it('fail-open: oyoqlarni o`qish xatosi — card: null, ogohlantirish, tafsilot baribir chiqadi', async () => {
    const market = marketPay();
    const { service, warn } = make(market, new Error('db down'));

    const res = await open(service, '419');

    expect(res.data.id).toBe('419');
    expect(res.data.card).toBeNull();
    expect(res.data.card_leg).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("o'tkazma kartasi olinmadi (history=419)"),
    );
  });

  it('Bosh kassa qatorining o`zi (SA/admin) — o`z kartasi, card_leg: null, oyoqlar o`qilmaydi', async () => {
    const main = mainPay();
    const { service, find } = make(main, [main, marketPay()]);

    const res = await open(service, '418');

    expect(res.data.card).toEqual(HUMO);
    expect(res.data.card_leg).toBeNull();
    expect(find.calls).toHaveLength(0);
  });

  it('filial kassasi qatori — 63HO6cBU: karta HECH QACHON (flag bilan ham)', async () => {
    const branch = leg('500', BRANCH, { card_id: '8' });
    const { service, find } = make(branch, [branch, mainPay()]);

    const res = await open(service, '500');

    expect(res.data.card).toBeNull();
    expect(res.data.card_leg).toBeNull();
    expect(find.calls).toHaveLength(0);
  });
});
