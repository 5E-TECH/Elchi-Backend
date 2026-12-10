import 'reflect-metadata';
import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import type { RmqContext } from '@nestjs/microservices';
import { PATTERN_METADATA } from '@nestjs/microservices/constants';
import { Test } from '@nestjs/testing';
import { catchError, from, of, throwError } from 'rxjs';
import request from 'supertest';
import { FindOperator, QueryFailedError } from 'typeorm';
import {
  AllExceptionsFilter,
  Roles,
  RpcExceptionFilter,
  Status,
} from '@app/common';
import { IdentityController } from '../../identity-service/src/identity.controller';
import { UserServiceService } from '../../identity-service/src/user-service.service';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { ROLES_KEY } from './auth/roles.decorator';
import { MarketOperatorGatewayController } from './market-operator-gateway.controller';

/**
 * i76gGjyq — /market-operators uchidan-uchiga (kontrakt darajasida).
 *
 * Zanjir: HTTP (supertest) → MarketOperatorGatewayController (HAQIQIY
 * RolesGuard, global ValidationPipe whitelist+forbidNonWhitelisted, gateway
 * filtrlari) → soxta RMQ transport (`@MessagePattern` metadata bo'yicha
 * marshrut, JSON round-trip, RpcException → oddiy xato obyekti) → HAQIQIY
 * IdentityController → HAQIQIY UserServiceService → xotiradagi `admins`.
 * Faqat JWT (JwtAuthGuard) soxta: `x-test-user` sarlavhasidagi payload.
 *
 * TC1 — market login → operator yaratish → ro'yxatda paydo bo'lishi.
 * TC2 — A ro'yxatida B operatorlari yo'q; A B nikini o'chira/tahrirlay olmaydi.
 * TC3 — market rolida GET /market-operators 200 (ilgari /users → 403).
 * TC5 — o'chirish va komissiya (percent/fixed) saqlanishi.
 */

type Row = Record<string, any>;

function matches(row: Row, clause: Record<string, unknown>): boolean {
  return Object.entries(clause).every(([key, expected]) => {
    if (expected instanceof FindOperator) {
      if (expected.type === 'not') {
        return String(row[key] ?? '') !== String(expected.value);
      }
      if (expected.type !== 'ilike') {
        throw new Error(`unsupported operator ${expected.type}`);
      }
      const needle = String(expected.value).replace(/%/g, '').toLowerCase();
      return String(row[key] ?? '')
        .toLowerCase()
        .includes(needle);
    }
    const actual = row[key] ?? null;
    const want = expected ?? null;
    if (actual === null || want === null) {
      return actual === want;
    }
    return String(actual) === String(want as string | number | boolean);
  });
}

function makeUsersRepo(seed: Row[]) {
  const rows: Row[] = seed.map((row) => ({ ...row }));
  let seq = 1000;
  const clauses = (where: unknown) =>
    (Array.isArray(where) ? where : [where]) as Record<string, unknown>[];
  return {
    rows,
    findOne: jest.fn(({ where }: { where: unknown }) => {
      const found = rows.find((row) =>
        clauses(where).some((clause) => matches(row, clause)),
      );
      return Promise.resolve(found ? { ...found } : null);
    }),
    findAndCount: jest.fn(
      ({
        where,
        skip = 0,
        take,
      }: {
        where: unknown;
        skip?: number;
        take?: number;
      }) => {
        const all = rows
          .filter((row) =>
            clauses(where).some((clause) => matches(row, clause)),
          )
          .sort((a, b) => Number(b.id) - Number(a.id));
        const page = all.slice(skip, take ? skip + take : undefined);
        return Promise.resolve([page.map((row) => ({ ...row })), all.length]);
      },
    ),
    find: jest.fn(({ where, take }: { where: unknown; take?: number }) =>
      Promise.resolve(
        rows
          .filter((row) =>
            clauses(where).some((clause) => matches(row, clause)),
          )
          .slice(0, take)
          .map((row) => ({ ...row })),
      ),
    ),
    create: jest.fn((value: Row) => ({ ...value })),
    save: jest.fn((entity: Row) => {
      if (!entity.id) {
        // DB partial unique'lar (1716000000291): telefon o'chirilmagan
        // qatorlar ichida — mijozlar va xodimlar ALOHIDA.
        const isCustomer = (row: Row) => row.role === Roles.CUSTOMER;
        if (
          rows.some(
            (row) =>
              !row.isDeleted &&
              row.phone_number === entity.phone_number &&
              isCustomer(row) === isCustomer(entity),
          )
        ) {
          return Promise.reject(
            new QueryFailedError(
              'INSERT',
              [],
              Object.assign(new Error('duplicate key'), { code: '23505' }),
            ),
          );
        }
        const now = new Date();
        const created = {
          ...entity,
          id: String(++seq),
          createdAt: now,
          updatedAt: now,
        };
        rows.push(created);
        return Promise.resolve({ ...created });
      }
      const index = rows.findIndex((row) => row.id === entity.id);
      rows[index] = { ...rows[index], ...entity, updatedAt: new Date() };
      return Promise.resolve({ ...rows[index] });
    }),
  };
}

/**
 * RMQ o'rniga: `{ cmd }` → IdentityController'dagi `@MessagePattern` metodi.
 * Yuk va javob JSON'dan o'tadi (undefined kalitlar tushib qoladi, Date →
 * satr), RpcException esa — xuddi Nest RMQ kabi — `getError()` obyekti
 * bo'lib qaytadi.
 */
function makeRmqTransport(controller: IdentityController) {
  const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
  const proto = IdentityController.prototype as unknown as Record<
    string,
    unknown
  >;
  const context = { getPattern: () => 'test' } as unknown as RmqContext;
  for (const key of Object.getOwnPropertyNames(proto)) {
    const method = proto[key];
    if (typeof method !== 'function') continue;
    const patterns = (Reflect.getMetadata(PATTERN_METADATA, method) ??
      []) as Array<{ cmd?: string }>;
    for (const pattern of patterns) {
      if (pattern?.cmd) {
        handlers.set(pattern.cmd, (payload) =>
          Promise.resolve(
            (method as (...args: unknown[]) => unknown).call(
              controller,
              payload,
              context,
            ),
          ),
        );
      }
    }
  }
  const roundTrip = <T>(value: T): T =>
    value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
  return {
    handlers,
    send: jest.fn((pattern: { cmd: string }, payload: unknown) => {
      const handler = handlers.get(pattern.cmd);
      if (!handler) {
        return throwError(() => ({
          statusCode: 500,
          message: `identity'da ${pattern.cmd} handleri yo'q`,
        }));
      }
      return from(handler(roundTrip(payload)).then(roundTrip)).pipe(
        catchError((error: unknown) =>
          throwError(() =>
            error instanceof RpcException ? error.getError() : error,
          ),
        ),
      );
    }),
  };
}

const MARKET_A = '10';
const MARKET_B = '20';

function seedRows(): Row[] {
  const base = { isDeleted: false, username: null, market_id: null };
  return [
    {
      ...base,
      id: MARKET_A,
      role: Roles.MARKET,
      status: Status.ACTIVE,
      name: 'Market A',
      phone_number: '+998900000010',
    },
    {
      ...base,
      id: MARKET_B,
      role: Roles.MARKET,
      status: Status.ACTIVE,
      name: 'Market B',
      phone_number: '+998900000020',
    },
    {
      ...base,
      id: '50',
      role: Roles.MARKET_OPERATOR,
      status: Status.ACTIVE,
      name: 'B operatori',
      phone_number: '+998905550050',
      market_id: MARKET_B,
      commission_type: null,
      commission_value: null,
    },
  ];
}

const asUser = (sub: string, role: string) =>
  JSON.stringify({ sub, username: `u${sub}`, roles: [role] });
const marketA = asUser(MARKET_A, 'MARKET'); // RolesGuard katta harfni ham normallaydi
const marketB = asUser(MARKET_B, 'market');
const admin = asUser('1', 'admin');

describe('MarketOperatorGatewayController ↔ identity (i76gGjyq)', () => {
  let app: INestApplication;
  let repo: ReturnType<typeof makeUsersRepo>;
  let transport: ReturnType<typeof makeRmqTransport>;

  beforeEach(async () => {
    repo = makeUsersRepo(seedRows());
    const noopClient = { send: jest.fn(() => of({})), emit: jest.fn() };
    const service = new UserServiceService(
      repo as any,
      noopClient as any, // search
      noopClient as any, // catalog
      noopClient as any, // order
      noopClient as any, // logistics
      noopClient as any, // finance
      noopClient as any, // branch
      {
        encrypt: jest.fn((plain: string) => Promise.resolve(`bcrypt$${plain}`)),
        compare: jest.fn(),
      } as any,
      { get: jest.fn() } as any,
      {
        log: jest.fn().mockResolvedValue(undefined),
        logChange: jest.fn().mockResolvedValue(undefined),
      } as any,
    );
    const identityController = new IdentityController(
      { ack: jest.fn(), nackForError: jest.fn() } as any,
      service,
      {} as any,
      {} as any,
    );
    transport = makeRmqTransport(identityController);

    const moduleRef = await Test.createTestingModule({
      controllers: [MarketOperatorGatewayController],
      providers: [{ provide: 'IDENTITY', useValue: transport }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string | undefined>;
            user?: unknown;
          }>();
          const raw = req.headers['x-test-user'];
          if (!raw) throw new UnauthorizedException();
          req.user = JSON.parse(raw);
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter(), new RpcExceptionFilter());
    await app.init();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  const http = () =>
    request(app.getHttpServer() as Parameters<typeof request>[0]);

  const createOperator = (user: string, body: Record<string, unknown>) =>
    http().post('/market-operators').set('x-test-user', user).send(body);

  const operatorBody = {
    name: 'Ali Valiyev',
    phone_number: '+998901234567',
    password: 'Secret123',
  };

  it('kontrakt: gateway yuboradigan har bir cmd identity`da handlerga ega', () => {
    expect([...transport.handlers.keys()]).toEqual(
      expect.arrayContaining([
        'identity.market_operator.create',
        'identity.market_operator.find_by_market',
        'identity.market_operator.delete',
        'identity.market_operator.update_commission',
        'identity.market_operator.set_status',
        'identity.market_operator.selectable',
        'identity.user.find_by_id',
      ]),
    );
  });

  it('rollar: boshqaruv yo`llari — faqat market; «Operator» tanlovi — yaratuvchi rollar', () => {
    const rolesOf = (method: keyof MarketOperatorGatewayController) =>
      Reflect.getMetadata(
        ROLES_KEY,
        Object.getOwnPropertyDescriptor(
          MarketOperatorGatewayController.prototype,
          method,
        )?.value,
      ) as string[];
    expect(rolesOf('list')).toEqual(['market']);
    expect(rolesOf('create')).toEqual(['market']);
    expect(rolesOf('remove')).toEqual(['market']);
    expect(rolesOf('updateCommission')).toEqual(['market']);
    expect(rolesOf('updateStatus')).toEqual(['market']);
    expect([...rolesOf('selectable')].sort()).toEqual(
      [
        'superadmin',
        'admin',
        'registrator',
        'manager',
        'branch',
        'market',
        'market_operator',
      ].sort(),
    );
  });

  it('TC1: market operator yaratadi → u ro`yxatda market_operator sifatida chiqadi', async () => {
    const created = await createOperator(marketA, operatorBody).expect(201);
    expect(created.body.data).toMatchObject({
      name: 'Ali Valiyev',
      phone_number: '+998901234567',
      role: 'market_operator',
      market_id: MARKET_A,
      status: 'active',
    });
    expect(created.body.data).not.toHaveProperty('password');

    const list = await http()
      .get('/market-operators?page=1&limit=100')
      .set('x-test-user', marketA)
      .expect(200);
    expect(list.body.data.items).toEqual([
      expect.objectContaining({
        id: created.body.data.id,
        role: 'market_operator',
        market_id: MARKET_A,
      }),
    ]);
    expect(list.body.data.meta).toMatchObject({
      page: 1,
      limit: 100,
      total: 1,
    });

    // Bazada parol hash holida.
    const stored = repo.rows.find((row) => row.id === created.body.data.id);
    expect(stored?.password).toBe('bcrypt$Secret123');
  });

  it('TC3: market rolida GET /market-operators → 200 (bo`sh ro`yxat ham)', async () => {
    const res = await http()
      .get('/market-operators')
      .set('x-test-user', marketA)
      .expect(200);
    expect(res.body.data.items).toEqual([]);
  });

  it.each([
    ['courier'],
    ['market_operator'],
    ['operator'],
    ['manager'],
    ['registrator'],
  ])('TC3: %s roli → 403 (RolesGuard)', async (role) => {
    await http()
      .get('/market-operators')
      .set('x-test-user', asUser('77', role))
      .expect(403);
    await createOperator(asUser('77', role), operatorBody).expect(403);
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('JWT yo`q → 401', async () => {
    await http().get('/market-operators').expect(401);
  });

  it('TC2: A ro`yxatida B operatorlari yo`q; B o`zinikini ko`radi', async () => {
    await createOperator(marketA, operatorBody).expect(201);

    const listA = await http()
      .get('/market-operators')
      .set('x-test-user', marketA)
      .expect(200);
    const idsA = listA.body.data.items.map((item: { id: string }) => item.id);
    expect(idsA).not.toContain('50');
    expect(
      listA.body.data.items.every(
        (item: { market_id: string }) => item.market_id === MARKET_A,
      ),
    ).toBe(true);

    const listB = await http()
      .get('/market-operators')
      .set('x-test-user', marketB)
      .expect(200);
    expect(
      listB.body.data.items.map((item: { id: string }) => item.id),
    ).toEqual(['50']);
  });

  it('TC2: market boshqa market_id so`rasa → 400; o`zinikini takrorlasa → 200', async () => {
    await http()
      .get(`/market-operators?market_id=${MARKET_B}`)
      .set('x-test-user', marketA)
      .expect(400);
    await http()
      .get(`/market-operators?market_id=${MARKET_A}`)
      .set('x-test-user', marketA)
      .expect(200);
    expect(transport.send).toHaveBeenCalledTimes(1);
  });

  it('TC2: tanadagi market_id/role → 400 (forbidNonWhitelisted), identity`ga yetmaydi', async () => {
    await createOperator(marketA, {
      ...operatorBody,
      market_id: MARKET_B,
    }).expect(400);
    await createOperator(marketA, { ...operatorBody, role: 'admin' }).expect(
      400,
    );
    expect(transport.send).not.toHaveBeenCalled();
    expect(
      repo.rows.filter((row) => row.role === Roles.MARKET_OPERATOR),
    ).toHaveLength(1);
  });

  it('TC2: A B operatorini o`chira olmaydi va komissiyasini o`zgartira olmaydi → 404', async () => {
    await http()
      .delete('/market-operators/50')
      .set('x-test-user', marketA)
      .expect(404);
    await http()
      .patch('/market-operators/50/commission')
      .set('x-test-user', marketA)
      .send({ commission_type: 'percent', commission_value: 50 })
      .expect(404);
    expect(repo.rows.find((row) => row.id === '50')).toMatchObject({
      isDeleted: false,
      commission_type: null,
    });
  });

  it('TC5: operatorni o`chirish → ro`yxatdan yo`qoladi, takroran → 404', async () => {
    const created = await createOperator(marketA, operatorBody).expect(201);
    const id = created.body.data.id as string;

    const deleted = await http()
      .delete(`/market-operators/${id}`)
      .set('x-test-user', marketA)
      .expect(200);
    expect(deleted.body.data).toEqual({ id });

    const list = await http()
      .get('/market-operators')
      .set('x-test-user', marketA)
      .expect(200);
    expect(list.body.data.items).toEqual([]);
    await http()
      .delete(`/market-operators/${id}`)
      .set('x-test-user', marketA)
      .expect(404);
  });

  it('TC5: komissiya percent → fixed saqlanadi va ro`yxatda ko`rinadi', async () => {
    const created = await createOperator(marketA, operatorBody).expect(201);
    const id = created.body.data.id as string;

    const percent = await http()
      .patch(`/market-operators/${id}/commission`)
      .set('x-test-user', marketA)
      .send({ commission_type: 'percent', commission_value: 5 })
      .expect(200);
    expect(percent.body.data).toMatchObject({
      commission_type: 'percent',
      commission_value: 5,
    });

    await http()
      .patch(`/market-operators/${id}/commission`)
      .set('x-test-user', marketA)
      .send({ commission_type: 'fixed', commission_value: 12000 })
      .expect(200);

    const list = await http()
      .get('/market-operators')
      .set('x-test-user', marketA)
      .expect(200);
    expect(list.body.data.items[0]).toMatchObject({
      id,
      commission_type: 'fixed',
      commission_value: 12000,
    });
  });

  it('TC5: komissiya validatsiyasi — DTO (gateway) va turi bo`yicha chegara (identity) → 400', async () => {
    const created = await createOperator(marketA, operatorBody).expect(201);
    const id = created.body.data.id as string;
    const patch = (body: Record<string, unknown>) =>
      http()
        .patch(`/market-operators/${id}/commission`)
        .set('x-test-user', marketA)
        .send(body);

    await patch({ commission_type: 'bonus', commission_value: 1 }).expect(400);
    await patch({ commission_value: -5 }).expect(400);
    await patch({ commission_value: '5' }).expect(400);
    await patch({ commission_value: 1.005 }).expect(400);
    await patch({ commission_value: 2_000_000 }).expect(400);
    await patch({ commission_type: 'percent', commission_value: 150 }).expect(
      400,
    ); // identity
    await patch({}).expect(400); // identity: hech bo'lmasa bitta maydon
    await patch({ commission_type: 'percent', market_id: MARKET_B }).expect(
      400,
    );
    expect(repo.rows.find((row) => row.id === id)?.commission_type).toBeNull();
  });

  it('noto`g`ri :id → 400 (ParseBigintIdPipe), identity`ga yetmaydi', async () => {
    await http()
      .delete('/market-operators/abc')
      .set('x-test-user', marketA)
      .expect(400);
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('yaratish: telefon band → 409; noto`g`ri telefon → 400', async () => {
    await createOperator(marketA, operatorBody).expect(201);
    await createOperator(marketB, { ...operatorBody, name: 'Boshqa' }).expect(
      409,
    );
    await createOperator(marketA, {
      ...operatorBody,
      phone_number: '123',
    }).expect(400);
  });

  it('superadmin/admin: ro`yxat ham, yaratish ham → 403 (faqat market)', async () => {
    await http()
      .get(`/market-operators?market_id=${MARKET_B}`)
      .set('x-test-user', admin)
      .expect(403);
    await http().get('/market-operators').set('x-test-user', admin).expect(403);
    await createOperator(admin, operatorBody).expect(403);
  });

  /**
   * GET /market-operators/selectable — buyurtma formasidagi «Operator»
   * tanlovi (BeePost `operators/selectable`). Market rol bo'yicha serverda:
   * market — o'zi, market operatori — biriktirilgan marketi, qolganlar —
   * `market_id` majburiy. Javob — faqat faol operatorlar `{ id, name }`.
   */
  describe('GET /market-operators/selectable («Operator» tanlovi)', () => {
    const selectable = (user: string, query = '') =>
      http()
        .get(`/market-operators/selectable${query}`)
        .set('x-test-user', user);
    const itemsOf = (res: { body: unknown }) =>
      (res.body as { data?: { items?: unknown } }).data?.items;

    const seedOperators = () => {
      const base = {
        isDeleted: false,
        username: null,
        role: Roles.MARKET_OPERATOR,
        status: Status.ACTIVE,
        commission_type: null,
        commission_value: null,
      };
      repo.rows.push(
        {
          ...base,
          id: '61',
          name: 'vali',
          phone_number: '+998905550061',
          market_id: MARKET_A,
        },
        {
          ...base,
          id: '62',
          name: 'Aziza',
          phone_number: '+998905550062',
          market_id: MARKET_A,
        },
        {
          ...base,
          id: '63',
          name: 'Nofaol',
          phone_number: '+998905550063',
          market_id: MARKET_A,
          status: Status.INACTIVE,
        },
        {
          ...base,
          id: '64',
          name: "O'chirilgan",
          phone_number: '+998905550064-d1',
          market_id: MARKET_A,
          isDeleted: true,
        },
        // Marketga biriktirilmagan operator.
        {
          ...base,
          id: '65',
          name: 'Yetim',
          phone_number: '+998905550065',
          market_id: null,
        },
      );
    };

    const A_ITEMS = [
      { id: '62', name: 'Aziza' },
      { id: '61', name: 'vali' },
    ];

    beforeEach(seedOperators);

    it('⭐ market — o`z faol operatorlari { id, name }, ism bo`yicha; `:id` yo`llari ushlamaydi', async () => {
      const res = await selectable(marketA).expect(200);
      expect(res.body).toEqual({
        statusCode: 200,
        message: 'success',
        data: { items: A_ITEMS },
      });
      expect(transport.send).toHaveBeenCalledWith(
        { cmd: 'identity.market_operator.selectable' },
        { market_id: MARKET_A },
      );
    });

    it('market: o`z market_id → 200; boshqa yoki noto`g`ri market_id → 400, identity`ga yetmaydi', async () => {
      await selectable(marketA, `?market_id=${MARKET_A}`).expect(200);
      transport.send.mockClear();
      await selectable(marketA, `?market_id=${MARKET_B}`).expect(400);
      await selectable(marketA, '?market_id=abc').expect(400);
      expect(transport.send).not.toHaveBeenCalled();
    });

    it('⭐ market operatori — biriktirilgan marketi (identity user.market_id), tanadagi emas', async () => {
      const res = await selectable(asUser('61', 'market_operator')).expect(200);
      expect(itemsOf(res)).toEqual(A_ITEMS);
      expect(transport.send).toHaveBeenCalledWith(
        { cmd: 'identity.user.find_by_id' },
        { id: '61' },
      );

      // B operatori — B ro'yxati.
      const b = await selectable(asUser('50', 'market_operator')).expect(200);
      expect(itemsOf(b)).toEqual([{ id: '50', name: 'B operatori' }]);
    });

    it('market operatori: o`z market_id → 200; begona market_id → 400 (ro`yxat so`ralmaydi)', async () => {
      await selectable(
        asUser('61', 'market_operator'),
        `?market_id=${MARKET_A}`,
      ).expect(200);
      transport.send.mockClear();
      await selectable(
        asUser('61', 'market_operator'),
        `?market_id=${MARKET_B}`,
      ).expect(400);
      expect(transport.send).not.toHaveBeenCalledWith(
        { cmd: 'identity.market_operator.selectable' },
        expect.anything(),
      );
    });

    it('marketga biriktirilmagan market operatori → 400', async () => {
      const res = await selectable(asUser('65', 'market_operator')).expect(400);
      expect(JSON.stringify(res.body)).toContain(
        'Operator hech qaysi marketga biriktirilmagan',
      );
      expect(transport.send).not.toHaveBeenCalledWith(
        { cmd: 'identity.market_operator.selectable' },
        expect.anything(),
      );
    });

    it.each([
      ['superadmin'],
      ['admin'],
      ['registrator'],
      ['manager'],
      ['branch'],
    ])(
      '⭐ %s — market_id MAJBURIY (yo`q / noto`g`ri → 400), berilsa — o`sha market',
      async (role) => {
        const user = asUser('1', role);
        await selectable(user).expect(400);
        await selectable(user, '?market_id=abc').expect(400);
        expect(transport.send).not.toHaveBeenCalled();

        const a = await selectable(user, `?market_id=${MARKET_A}`).expect(200);
        expect(itemsOf(a)).toEqual(A_ITEMS);
        const b = await selectable(user, `?market_id=${MARKET_B}`).expect(200);
        expect(itemsOf(b)).toEqual([{ id: '50', name: 'B operatori' }]);
      },
    );

    it.each([
      ['courier'],
      ['operator'],
      ['customer'],
      ['logist'],
      ['investor'],
    ])('%s roli → 403 (RolesGuard), identity`ga yetmaydi', async (role) => {
      await selectable(asUser('77', role), `?market_id=${MARKET_A}`).expect(
        403,
      );
      expect(transport.send).not.toHaveBeenCalled();
    });

    it('JWT yo`q → 401', async () => {
      await http().get('/market-operators/selectable').expect(401);
    });
  });

  describe('mFkrqvMi — PATCH /market-operators/:id/status', () => {
    const setStatus = (user: string, id: string, body: unknown) =>
      http()
        .patch(`/market-operators/${id}/status`)
        .set('x-test-user', user)
        .send(body as object);

    it('⭐ market o`z operatorini nofaol qiladi → 200, sessiya yopiladi, ro`yxatda «nofaol»; qayta faol → 200', async () => {
      const created = await createOperator(marketA, operatorBody).expect(201);
      const id = created.body.data.id as string;
      const row = repo.rows.find((r) => r.id === id)!;
      row.refresh_token = 'hash';
      row.session_epoch = 0;

      const off = await setStatus(marketA, id, { status: 'inactive' }).expect(
        200,
      );
      expect(off.body.data).toMatchObject({ id, status: 'inactive' });
      expect(off.body.data).not.toHaveProperty('refresh_token');
      expect(repo.rows.find((r) => r.id === id)).toMatchObject({
        status: 'inactive',
        refresh_token: null,
        session_epoch: 1,
        isDeleted: false,
      });

      const list = await http()
        .get('/market-operators?status=inactive')
        .set('x-test-user', marketA)
        .expect(200);
      expect(list.body.data.items).toEqual([
        expect.objectContaining({ id, status: 'inactive' }),
      ]);

      const on = await setStatus(marketA, id, { status: 'active' }).expect(200);
      expect(on.body.data).toMatchObject({ id, status: 'active' });
      expect(transport.send).toHaveBeenCalledWith(
        { cmd: 'identity.market_operator.set_status' },
        {
          id,
          market_id: MARKET_A,
          dto: { status: 'active' },
          requester: { id: MARKET_A, roles: ['market'] },
        },
      );
    });

    it('⭐ A B ning operatorini nofaol qila olmaydi → 404 (qator o`zgarmaydi)', async () => {
      await setStatus(marketA, '50', { status: 'inactive' }).expect(404);
      expect(repo.rows.find((r) => r.id === '50')).toMatchObject({
        status: 'active',
      });
    });

    it.each([
      [{ status: 'blocked' }],
      [{ status: 'ACTIVE' }],
      [{}],
      [{ status: null }],
      [{ status: 'inactive', market_id: MARKET_B }],
      [{ status: 'inactive', role: 'admin' }],
    ])('noto`g`ri tana %j → 400, identity`ga yetmaydi', async (body) => {
      await setStatus(marketA, '50', body).expect(400);
      expect(transport.send).not.toHaveBeenCalled();
    });

    it('noto`g`ri :id → 400 (ParseBigintIdPipe)', async () => {
      await setStatus(marketA, 'abc', { status: 'inactive' }).expect(400);
      expect(transport.send).not.toHaveBeenCalled();
    });

    it.each([
      ['admin'],
      ['superadmin'],
      ['market_operator'],
      ['courier'],
      ['manager'],
    ])('%s roli → 403 (RolesGuard), identity`ga yetmaydi', async (role) => {
      await setStatus(asUser('50', role), '50', {
        status: 'inactive',
      }).expect(403);
      expect(transport.send).not.toHaveBeenCalled();
      expect(repo.rows.find((r) => r.id === '50')?.status).toBe('active');
    });
  });

  describe('B3ZtzCCx — POST /market-operators ixtiyoriy komissiya bilan (atomik)', () => {
    const liveOperatorsOfA = () =>
      repo.rows.filter(
        (row) =>
          row.role === Roles.MARKET_OPERATOR &&
          row.market_id === MARKET_A &&
          !row.isDeleted,
      );

    it('⭐ bitta so`rov: operator + komissiya → 201, ro`yxatda ko`rinadi, PATCH chaqirilmaydi', async () => {
      const created = await createOperator(marketA, {
        ...operatorBody,
        commission_type: 'percent',
        commission_value: 7.5,
      }).expect(201);
      expect(created.body.data).toMatchObject({
        role: 'market_operator',
        market_id: MARKET_A,
        commission_type: 'percent',
        commission_value: 7.5,
      });
      // Yagona RMQ chaqiruvi — create, komissiya bilan.
      expect(transport.send).toHaveBeenCalledTimes(1);
      expect(transport.send).toHaveBeenCalledWith(
        { cmd: 'identity.market_operator.create' },
        expect.objectContaining({
          market_id: MARKET_A,
          dto: {
            ...operatorBody,
            commission_type: 'percent',
            commission_value: 7.5,
          },
        }),
      );

      const list = await http()
        .get('/market-operators')
        .set('x-test-user', marketA)
        .expect(200);
      expect(list.body.data.items[0]).toMatchObject({
        id: created.body.data.id,
        commission_type: 'percent',
        commission_value: 7.5,
      });
    });

    it('fixed 12 000 → 201; komissiyasiz (avvalgidek) → 201, null, payload`da komissiya kaliti yo`q', async () => {
      const fixed = await createOperator(marketA, {
        ...operatorBody,
        commission_type: 'fixed',
        commission_value: 12000,
      }).expect(201);
      expect(fixed.body.data).toMatchObject({
        commission_type: 'fixed',
        commission_value: 12000,
      });

      transport.send.mockClear();
      const plain = await createOperator(marketA, {
        ...operatorBody,
        phone_number: '+998901234568',
      }).expect(201);
      expect(plain.body.data).toMatchObject({
        commission_type: null,
        commission_value: null,
      });
      const payload = transport.send.mock.calls[0][1] as {
        dto: Record<string, unknown>;
      };
      expect(payload.dto).not.toHaveProperty('commission_type');
      expect(payload.dto).not.toHaveProperty('commission_value');
    });

    it.each([
      ['DTO: noma`lum tur', { commission_type: 'bonus', commission_value: 1 }],
      ['DTO: manfiy', { commission_type: 'fixed', commission_value: -5 }],
      ['DTO: satr', { commission_type: 'percent', commission_value: '5' }],
      ['DTO: 3 kasr', { commission_type: 'percent', commission_value: 1.005 }],
      [
        'DTO: 2 000 000',
        { commission_type: 'fixed', commission_value: 2_000_000 },
      ],
      [
        'identity: percent 150',
        { commission_type: 'percent', commission_value: 150 },
      ],
      ['identity: faqat turi', { commission_type: 'percent' }],
      ['identity: faqat qiymati', { commission_value: 5 }],
    ])('⭐ %s → 400 va operator YARATILMAYDI', async (_label, extra) => {
      await createOperator(marketA, { ...operatorBody, ...extra }).expect(400);
      expect(liveOperatorsOfA()).toHaveLength(0);
    });
  });
});
