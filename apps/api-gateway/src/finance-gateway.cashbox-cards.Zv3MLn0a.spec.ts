import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Workbook } from 'exceljs';
import { of, throwError } from 'rxjs';
import request from 'supertest';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { RolesGuard } from './auth/roles.guard';
import { FinanceGatewayController } from './finance-gateway.controller';
import {
  PaymentBranchToMainRequestDto,
  PaymentFromCourierRequestDto,
} from './dto/finance.swagger.dto';

/**
 * Zv3MLn0a — kassa kartalari / hisob raqamlari gateway kontrakti: tafsilotlar
 * (last4 FAQAT 4 raqam), smena sozlamalari faqat SUPERADMIN, menejer faqat o'z
 * filiali kassasi kartalari (boshqa filial — 403), PATCH (Asosiy kartada
 * ham), make-default, ko'chirma Excel, to'lovlarda filial kartasi.
 */
describe('Zv3MLn0a — /finance/cashbox/cards gateway kontrakti', () => {
  let app: INestApplication;
  let user: Record<string, unknown> = { sub: '9', roles: ['superadmin'] };
  const finance = {
    send: jest.fn((): any => of({ statusCode: 200, data: { ok: true } })),
  };
  const branch = {
    send: jest.fn(() => of({ statusCode: 200, data: { id: '13' } })),
  };
  const identity = { send: jest.fn((): any => of({ data: [] })) };

  const SUPERADMIN = { sub: '9', roles: ['superadmin'] };
  const ADMIN = { sub: '8', roles: ['admin'] };
  const MANAGER = { sub: '25', roles: ['manager'], branch_id: '13' };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [FinanceGatewayController],
      providers: [
        { provide: 'FINANCE', useValue: finance },
        { provide: 'IDENTITY', useValue: identity },
        { provide: 'BRANCH', useValue: branch },
        { provide: 'ORDER', useValue: { send: jest.fn() } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => { getRequest: () => any };
        }) => {
          context.switchToHttp().getRequest().user = user;
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    user = SUPERADMIN;
    finance.send.mockClear();
    finance.send.mockImplementation(() =>
      of({ statusCode: 200, data: { ok: true } }),
    );
  });

  const lastCall = () =>
    (finance.send.mock.calls as unknown as Array<[{ cmd: string }, any]>).at(
      -1,
    );

  it('POST: tafsilotlar finance ga; last4 4 raqamdan uzun / raqam emas → 400 (finance chaqirilmaydi); noma`lum tur → 400', async () => {
    const ok = await request(app.getHttpServer())
      .post('/finance/cashbox/cards')
      .send({
        name: 'Humo virtual',
        kind: 'virtual_card',
        bank_name: 'Hamkorbank',
        card_network: 'Humo',
        last4: '4417',
        holder_name: 'Aziz Rahimov',
        note: 'Click',
        branch_id: '13',
        make_default: true,
      });
    expect(ok.status).toBe(201);
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.create' },
      {
        name: 'Humo virtual',
        kind: 'virtual_card',
        bank_name: 'Hamkorbank',
        card_network: 'Humo',
        last4: '4417',
        holder_name: 'Aziz Rahimov',
        note: 'Click',
        branch_id: '13',
        make_default: true,
        created_by: '9',
      },
    ]);

    finance.send.mockClear();
    for (const body of [
      { name: 'K', last4: '8600123412341234' },
      { name: 'K', last4: '12345' },
      { name: 'K', last4: '12a4' },
      { name: 'K', last4: 1234 },
      { name: 'K', kind: 'crypto' },
      { name: 'K', card_number: '8600123412341234' },
    ]) {
      const bad = await request(app.getHttpServer())
        .post('/finance/cashbox/cards')
        .send(body);
      expect(bad.status).toBe(400);
    }
    const pan = await request(app.getHttpServer())
      .patch('/finance/cashbox/cards/3')
      .send({ last4: '8600123412341234' });
    expect(pan.status).toBe(400);
    expect(JSON.stringify(pan.body)).toContain('last4');
    expect(finance.send).not.toHaveBeenCalled();
  });

  it('smena sozlamalari: ADMIN → 403 (yaratish ham, tahrir ham); SUPERADMIN → allow_shift_settings', async () => {
    user = ADMIN;
    for (const [method, url] of [
      ['post', '/finance/cashbox/cards'],
      ['patch', '/finance/cashbox/cards/3'],
    ] as const) {
      const res = await request(app.getHttpServer())
        [method](url)
        .send({ name: 'K', require_photo_on_shift_close: true });
      expect(res.status).toBe(403);
    }
    const ai = await request(app.getHttpServer())
      .patch('/finance/cashbox/cards/3')
      .send({ ai_check_enabled: false });
    expect(ai.status).toBe(403);
    expect(finance.send).not.toHaveBeenCalled();

    // ADMIN boshqa maydonlarni o'zgartira oladi (bayroqsiz).
    await request(app.getHttpServer())
      .patch('/finance/cashbox/cards/3')
      .send({ bank_name: 'Agrobank' });
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.update' },
      { bank_name: 'Agrobank', id: '3', updated_by: '8' },
    ]);

    user = SUPERADMIN;
    await request(app.getHttpServer())
      .patch('/finance/cashbox/cards/3')
      .send({ require_photo_on_shift_close: true, ai_check_enabled: true });
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.update' },
      {
        require_photo_on_shift_close: true,
        ai_check_enabled: true,
        allow_shift_settings: true,
        id: '3',
        updated_by: '9',
      },
    ]);
  });

  it('PATCH: faqat nom — eski `rename` buyrug`i; bo`sh body → 400; make-default → make_default', async () => {
    await request(app.getHttpServer())
      .patch('/finance/cashbox/cards/3')
      .send({ name: 'Uzcard' });
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.rename' },
      { id: '3', name: 'Uzcard', updated_by: '9' },
    ]);
    finance.send.mockClear();
    const empty = await request(app.getHttpServer())
      .patch('/finance/cashbox/cards/3')
      .send({});
    expect(empty.status).toBe(400);
    expect(finance.send).not.toHaveBeenCalled();

    const md = await request(app.getHttpServer()).post(
      '/finance/cashbox/cards/7/make-default',
    );
    expect(md.status).toBe(201);
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.make_default' },
      { id: '7', updated_by: '9' },
    ]);
  });

  it('⭐ MENEJER: ro`yxat / jurnal / ko`chirma — doim o`z filiali (branch_id JWT dan); boshqa filial → 403', async () => {
    user = MANAGER;
    await request(app.getHttpServer()).get('/finance/cashbox/cards');
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.list' },
      { include_inactive: false, branch_id: '13' },
    ]);
    await request(app.getHttpServer()).get(
      '/finance/cashbox/cards?branch_id=13',
    );
    expect(lastCall()?.[1]).toMatchObject({ branch_id: '13' });

    finance.send.mockClear();
    for (const url of [
      '/finance/cashbox/cards?branch_id=14',
      '/finance/cashbox/cards/movements?branch_id=14',
    ]) {
      const res = await request(app.getHttpServer()).get(url);
      expect(res.status).toBe(403);
    }
    expect(finance.send).not.toHaveBeenCalled();

    await request(app.getHttpServer()).get('/finance/cashbox/cards/5/ledger');
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.ledger' },
      expect.objectContaining({ id: '5', branch_id: '13' }),
    ]);
    await request(app.getHttpServer()).get(
      '/finance/cashbox/cards/movements?card_id=5',
    );
    expect(lastCall()?.[1]).toMatchObject({ card_id: '5', branch_id: '13' });

    // Finance doirani tekshiradi: boshqa filial kartasi → 403 o'tadi.
    finance.send.mockImplementationOnce(() =>
      throwError(() => ({
        statusCode: 403,
        message: 'Bu karta sizning filialingiz kassasiga tegishli emas',
      })),
    );
    const foreign = await request(app.getHttpServer()).get(
      '/finance/cashbox/cards/99/ledger',
    );
    expect(foreign.status).toBe(403);
  });

  it('SUPERADMIN: branch_id ixtiyoriy (yo`q — asosiy kassa), noto`g`ri branch_id → 400', async () => {
    await request(app.getHttpServer()).get('/finance/cashbox/cards');
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.list' },
      { include_inactive: false },
    ]);
    await request(app.getHttpServer()).get(
      '/finance/cashbox/cards?branch_id=14&include_inactive=true',
    );
    expect(lastCall()?.[1]).toEqual({
      include_inactive: true,
      branch_id: '14',
    });
    finance.send.mockClear();
    const bad = await request(app.getHttpServer()).get(
      '/finance/cashbox/cards?branch_id=abc',
    );
    expect(bad.status).toBe(400);
    expect(finance.send).not.toHaveBeenCalled();
  });

  it('GET /:id/ledger/export — xlsx, oraliqdagi barcha qatorlar (`all: true`)', async () => {
    finance.send.mockImplementation(() =>
      of({
        statusCode: 200,
        data: {
          card: { id: '5', name: 'Humo' },
          items: [
            {
              kind: 'income',
              created_at: '2026-10-25T10:00:00.000Z',
              amount: 1000,
              delta: 1000,
              balance_after: 1000,
              payment_method: 'click',
              comment: '=HYPERLINK("x")',
            },
          ],
        },
      }),
    );
    const res = await request(app.getHttpServer())
      .get('/finance/cashbox/cards/5/ledger/export?from_date=2026-10-01')
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['content-disposition']).toContain('karta-5');
    expect((res.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.ledger' },
      expect.objectContaining({ id: '5', from_date: '2026-10-01', all: true }),
    ]);
  });

  it("ko'chirma Excel (B4): nomlar bulk — qarshi karta va «Kiritgan»; xato bo'lsa #id bilan fayl chiqadi", async () => {
    const ledger = {
      cashbox_type: 'branch',
      branch_id: '13',
      card: { id: '5', name: 'Humo', last4: '4417' },
      summary: {
        opening_balance: 0,
        closing_balance: 1000,
        current_balance: 1000,
      },
      items: [
        {
          kind: 'transfer_in',
          created_at: '2026-10-25T10:00:00.000Z',
          amount: 1000,
          delta: 1000,
          balance_after: 1000,
          counterparty_card_id: '9',
          comment: '=HYPERLINK("x")',
          created_by: '77',
        },
      ],
    };
    const serve = (cards: () => unknown) =>
      finance.send.mockImplementation(((pattern: { cmd: string }) =>
        pattern.cmd === 'finance.cashbox.cards.list'
          ? cards()
          : of({ statusCode: 200, data: ledger })) as never);
    const sheet = async () => {
      const res = await request(app.getHttpServer())
        .get('/finance/cashbox/cards/5/ledger/export')
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toBe(
        'attachment; filename="karta-5-kochirma.xlsx"',
      );
      const workbook = new Workbook();
      await workbook.xlsx.load(res.body as never);
      return workbook.worksheets[0];
    };

    user = MANAGER;
    identity.send.mockImplementation(() =>
      of({ data: [{ id: '77', name: 'Ali Valiyev' }] }),
    );
    serve(() => of({ data: { cards: [{ id: '9', name: 'Uzcard zaxira' }] } }));
    const named = await sheet();
    expect(named.getCell('J12').value).toBe('Uzcard zaxira');
    expect(named.getCell('L12').value).toBe('Ali Valiyev');
    expect(named.getCell('K12').value).toBe('=HYPERLINK("x")');
    expect(lastCall()).toEqual([
      { cmd: 'finance.cashbox.cards.list' },
      { include_inactive: true, branch_id: '13' },
    ]);

    identity.send.mockImplementation(() => throwError(() => new Error('x')));
    serve(() => throwError(() => new Error('timeout')));
    const anonymous = await sheet();
    expect(anonymous.getCell('J12').value).toBe('#9');
    expect(anonymous.getCell('L12').value).toBe('#77');
  });

  describe("ko'chirma qatoriga nomlar (2026-12-19, maket v3)", () => {
    const ledgerItems = () => [
      {
        kind: 'expense',
        source: 'history',
        id: '301',
        created_at: '2026-12-19T08:01:00.000Z',
        amount: 10_000_000,
        delta: -10_000_000,
        balance_after: 6_324_000,
        source_type: 'market_payment',
        payment_method: 'click',
        source_user_id: '501',
        source_party: 'user',
        created_by: '77',
        day_key: '2026-12-19',
      },
      {
        kind: 'income',
        source: 'history',
        id: '300',
        created_at: '2026-12-17T05:57:00.000Z',
        amount: 20_000_000,
        delta: 20_000_000,
        balance_after: 16_324_000,
        source_type: 'branch_to_main',
        payment_method: 'click',
        // FILIAL id si — identity'ga yuborilmasligi kerak.
        source_user_id: '13',
        source_party: 'branch',
        created_by: '77',
        day_key: '2026-12-17',
      },
      {
        kind: 'expense',
        source: 'history',
        id: '299',
        created_at: '2026-12-16T18:00:00.000Z',
        amount: 1_600_000,
        delta: -1_600_000,
        balance_after: -3_676_000,
        source_type: 'manual_expense',
        payment_method: 'click',
        source_user_id: null,
        source_party: null,
        expense_category_name: 'Qaytarilgan pullar',
        comment: 'viktorya sekrek',
        created_by: '16022',
        day_key: '2026-12-16',
      },
      {
        kind: 'transfer_out',
        source: 'movement',
        id: '7',
        created_at: '2026-12-16T17:00:00.000Z',
        amount: 500,
        delta: -500,
        balance_after: -2_076_000,
        counterparty_card_id: '9',
        created_by: null,
        day_key: '2026-12-16',
      },
    ];
    const serveLedger = (items: Array<Record<string, unknown>>) =>
      finance.send.mockImplementation(() =>
        of({
          statusCode: 200,
          message: 'Card ledger',
          data: {
            cashbox_type: 'main',
            card: { id: '5', name: 'Saidjon Ismatov' },
            items,
            day_totals: {
              '2026-12-19': {
                total_in: 0,
                total_out: 10_000_000,
                net: -10_000_000,
                count: 1,
              },
            },
            pagination: { total: items.length, page: 1, limit: 20 },
          },
        }),
      );
    const identityIds = () =>
      (identity.send.mock.calls as unknown as Array<[unknown, any]>)
        .filter(
          ([p]) => (p as { cmd?: string }).cmd === 'identity.user.find_by_ids',
        )
        .flatMap(([, payload]) => payload.ids as string[]);

    beforeEach(() => {
      identity.send.mockReset();
      branch.send.mockReset();
      identity.send.mockImplementation(() =>
        of({
          data: [
            // PII maydonlari javobga O'TMASLIGI kerak.
            { id: '77', name: 'Bekzod Ismatov', phone_number: '+998901112233' },
            { id: '501', name: '9028 (beepost)', username: 'beepost9028' },
            // Filial id si bilan bir xil raqamli BEGONA foydalanuvchi.
            { id: '13', name: 'Begona Odam' },
          ],
        }),
      );
      branch.send.mockImplementation(((pattern: { cmd: string }) =>
        pattern.cmd === 'branch.find_all'
          ? of({
              statusCode: 200,
              data: { items: [{ id: '13', name: 'Qiziltepa filiali' }] },
            })
          : of({ statusCode: 200, data: { id: '13' } })) as never);
    });

    it('JSON: created_by_user / source_user / source_branch; filial id si identity ga bormaydi; PII yo`q', async () => {
      serveLedger(ledgerItems());
      const res = await request(app.getHttpServer()).get(
        '/finance/cashbox/cards/5/ledger?page=1&limit=20',
      );
      expect(res.status).toBe(200);
      expect(identityIds()).toEqual(['77', '501', '16022']);
      expect(identityIds()).not.toContain('13');
      const [market, fromBranch, manual, movement] = res.body.data.items;
      expect(market).toMatchObject({
        created_by_user: { id: '77', name: 'Bekzod Ismatov' },
        source_user: { id: '501', name: '9028 (beepost)' },
        source_branch: null,
      });
      expect(fromBranch).toMatchObject({
        source_user: null,
        source_branch: { id: '13', name: 'Qiziltepa filiali' },
      });
      // Ismi topilmagan xodim — null (FE «—»).
      expect(manual).toMatchObject({
        created_by_user: null,
        source_user: null,
        source_branch: null,
        expense_category_name: 'Qaytarilgan pullar',
      });
      expect(movement).toMatchObject({
        created_by_user: null,
        source_user: null,
        source_branch: null,
      });
      expect(JSON.stringify(res.body)).not.toMatch(
        /phone_number|username|Begona/,
      );
      // Qolgan konvert o'zgarmaydi.
      expect(res.body.message).toBe('Card ledger');
      expect(res.body.data.day_totals['2026-12-19'].net).toBe(-10_000_000);
      expect(res.body.data.pagination.total).toBe(4);
    });

    it('JSON: identity / branch ishlamasa — 200, nomlar null', async () => {
      serveLedger(ledgerItems());
      identity.send.mockImplementation(() =>
        throwError(() => new Error('down')),
      );
      branch.send.mockImplementation(() => throwError(() => new Error('down')));
      const res = await request(app.getHttpServer()).get(
        '/finance/cashbox/cards/5/ledger',
      );
      expect(res.status).toBe(200);
      for (const row of res.body.data.items) {
        expect(row.created_by_user).toBeNull();
        expect(row.source_user).toBeNull();
        expect(row.source_branch).toBeNull();
      }
    });

    it("JSON: bo'sh sahifa — identity/branch chaqirilmaydi; filial qatori bo'lmasa branch.find_all yo'q", async () => {
      serveLedger([]);
      const empty = await request(app.getHttpServer()).get(
        '/finance/cashbox/cards/5/ledger',
      );
      expect(empty.status).toBe(200);
      expect(empty.body.data.items).toEqual([]);
      expect(identity.send).not.toHaveBeenCalled();
      expect(branch.send).not.toHaveBeenCalled();

      serveLedger([ledgerItems()[0]]);
      await request(app.getHttpServer()).get('/finance/cashbox/cards/5/ledger');
      expect(branch.send).not.toHaveBeenCalled();
    });

    it('Excel «Manba»: «tur · kontragent · kategoriya»', async () => {
      serveLedger(ledgerItems());
      const res = await request(app.getHttpServer())
        .get('/finance/cashbox/cards/5/ledger/export')
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(res.status).toBe(200);
      expect(identityIds()).not.toContain('13');
      const workbook = new Workbook();
      await workbook.xlsx.load(res.body as never);
      const ws = workbook.worksheets[0];
      // Eskidan yangiga: 12 — o'tkazma, 13 — qo'lda chiqim, 14 — filial, 15 — market.
      const manba = [12, 13, 14, 15].map((r) => ws.getCell(`H${r}`).value);
      expect(manba).toEqual([
        null,
        "Qo'lda chiqim · Qaytarilgan pullar",
        "Filialdan bosh ofisga o'tkazma · Qiziltepa filiali",
        "Market to'lovi · 9028 (beepost)",
      ]);
      expect(ws.getCell('L15').value).toBe('Bekzod Ismatov');
    });
  });

  it('to`lovlar: filial→HQ `card_id` finance ga, `branch_card_id` (63HO6cBU) — e`tiborsiz; kuryerdan qabul DTO `card_id` ni qabul qiladi (raqam bo`lmasa xato)', async () => {
    await request(app.getHttpServer())
      .post('/finance/cashbox/payment/branch-to-main')
      .send({
        branch_id: '13',
        amount: 1000,
        payment_method: 'click',
        card_id: '3',
        branch_card_id: '7',
      });
    expect(lastCall()?.[1]).toMatchObject({
      branch_id: '13',
      card_id: '3',
    });
    expect(lastCall()?.[1]).not.toHaveProperty('branch_card_id');

    const dto = (body: Record<string, unknown>, cls: any) =>
      validate(plainToInstance(cls, body), {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
    expect(
      await dto(
        {
          courier_id: '501',
          amount: 1000,
          payment_method: 'click',
          card_id: '7',
        },
        PaymentFromCourierRequestDto,
      ),
    ).toEqual([]);
    expect(
      (
        await dto(
          {
            courier_id: '501',
            amount: 1000,
            payment_method: 'click',
            card_id: 'x',
          },
          PaymentFromCourierRequestDto,
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(
      (
        await dto(
          {
            branch_id: '13',
            amount: 1,
            payment_method: 'click',
            branch_card_id: '12a',
          },
          PaymentBranchToMainRequestDto,
        )
      ).length,
    ).toBeGreaterThan(0);
  });
});
