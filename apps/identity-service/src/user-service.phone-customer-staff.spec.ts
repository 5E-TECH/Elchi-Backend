import { RpcException } from '@nestjs/microservices';
import { of } from 'rxjs';
import { FindOperator } from 'typeorm';
import { Roles, Status } from '@app/common';
import { UserServiceService } from './user-service.service';

/**
 * Migratsiya 1716000000291 (Rizo e2e, 2026-12-10): telefon MIJOZ va XODIM
 * uchun ALOHIDA noyob (BeePost bilan bir xil).
 *
 * Ssenariy: kuryer X raqam bilan bor →
 *  - hamkor / buyurtma shu raqamli mijozga posilka ochadi: yangi CUSTOMER
 *    qatori (201) — `user-service.create-customer-phone.spec.ts`;
 *  - kuryer login'i avvalgidek — `auth/auth.login-customer-staff.spec.ts`;
 *  - IKKINCHI kuryer (yoki boshqa xodim) shu raqam bilan — hali ham 409;
 *  - mijozdagi raqam bilan xodim ochish — ruxsat (alohida qator);
 *  - mijoz bilan mijoz takrori — avvalgidek bitta yozuv / 409.
 */

type Row = Record<string, unknown>;

const PHONE = '+998900000011';

/** TypeORM `where` — tenglik va `Not(...)`. */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (expected instanceof FindOperator) {
      if (expected.type === 'not') return row[key] !== expected.value;
      throw new Error(`unsupported operator ${expected.type}`);
    }
    return row[key] === expected;
  });
}

function makeService(seed: Row[]) {
  const rows: Row[] = seed.map((row) => ({ ...row }));
  const repo = {
    rows,
    findOne: jest.fn(({ where }: { where: Row }) => {
      const found = rows.find((row) => matches(row, where));
      return Promise.resolve(found ? { ...found } : null);
    }),
    create: jest.fn((value: Row) => ({ ...value })),
    save: jest.fn((value: Row) => {
      const saved = { ...value, id: String(700 + rows.length) };
      rows.push(saved);
      return Promise.resolve({ ...saved });
    }),
  };
  const ok = {
    send: jest.fn(() => of({ statusCode: 201, data: { id: 'cb-1' } })),
    emit: jest.fn(),
  };
  const logisticsClient = {
    send: jest.fn(() => of({ data: { id: '3', name: 'Andijon' } })),
    emit: jest.fn(),
  };
  const service = new UserServiceService(
    repo as never,
    ok as never, // search
    ok as never, // catalog
    ok as never, // order
    logisticsClient as never, // logistics
    ok as never, // finance
    ok as never, // branch
    {
      encrypt: jest.fn().mockResolvedValue('hashed'),
      compare: jest.fn(),
    } as never,
    { get: jest.fn() } as never,
    {
      log: jest.fn().mockResolvedValue(undefined),
      logChange: jest.fn().mockResolvedValue(undefined),
    } as never,
  );
  return { service, repo };
}

const base = (over: Row): Row => ({
  phone_number: PHONE,
  status: Status.ACTIVE,
  isDeleted: false,
  ...over,
});
const COURIER = base({ id: '25', role: Roles.COURIER, name: 'Kuryer Ali' });
const CUSTOMER = base({ id: '900', role: Roles.CUSTOMER, name: 'Mijoz Vali' });

const courierDto = () =>
  ({
    name: 'TEST Kuryer',
    phone_number: PHONE,
    password: 'Test-Parol-2026',
    tariff_home: 15000,
    tariff_center: 10000,
    region_id: '3',
  }) as never;

const SUPERADMIN = { id: '1', roles: [Roles.SUPERADMIN] };

async function statusOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return ((error as RpcException).getError() as { statusCode?: number })
      .statusCode;
  }
  return 'ok';
}

describe('1716000000291 — xodim yaratish: takror faqat xodimlar orasida', () => {
  it('⭐ kuryer X raqam bilan bor → ikkinchi kuryer shu raqam bilan — hali ham 409', async () => {
    const { service, repo } = makeService([COURIER, CUSTOMER]);
    expect(
      await statusOf(service.createCourier(courierDto(), SUPERADMIN)),
    ).toBe(409);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('⭐ raqam FAQAT mijozda → kuryer yaratiladi (201), mijoz qatoriga tegilmaydi', async () => {
    const { service, repo } = makeService([CUSTOMER]);
    const res = (await service.createCourier(courierDto(), SUPERADMIN)) as {
      statusCode: number;
    };
    expect(res.statusCode).toBe(201);
    const sameNumber = repo.rows.filter((row) => row.phone_number === PHONE);
    expect(sameNumber.map((row) => row.role).sort()).toEqual(
      [Roles.COURIER, Roles.CUSTOMER].sort(),
    );
    expect(sameNumber.find((row) => row.id === '900')).toEqual(CUSTOMER);
  });

  it('boshqa xodim rolida band (market) → kuryer 409', async () => {
    const { service } = makeService([
      base({ id: '30', role: Roles.MARKET, name: 'Market' }),
    ]);
    expect(
      await statusOf(service.createCourier(courierDto(), SUPERADMIN)),
    ).toBe(409);
  });

  it("o'chirilgan kuryerdagi raqam band emas", async () => {
    const { service } = makeService([{ ...COURIER, isDeleted: true }]);
    expect(
      await statusOf(service.createCourier(courierDto(), SUPERADMIN)),
    ).toBe('ok');
  });
});

describe('1716000000291 — ensurePhoneUnique guruh bo`yicha', () => {
  const ensure = (service: UserServiceService) =>
    (
      service as unknown as {
        ensurePhoneUnique: (
          phone: string,
          exceptId?: string,
          role?: Roles,
        ) => Promise<void>;
      }
    ).ensurePhoneUnique.bind(service);

  it.each([
    // [mavjud qatorlar, tekshirilayotgan rol, kutilgan]
    ['kuryer bor, xodim tekshiruvi', [COURIER], undefined, 409],
    ['mijoz bor, xodim tekshiruvi', [CUSTOMER], undefined, 'ok'],
    ['kuryer bor, mijoz tekshiruvi', [COURIER], Roles.CUSTOMER, 'ok'],
    ['mijoz bor, mijoz tekshiruvi', [CUSTOMER], Roles.CUSTOMER, 409],
    ['kuryer bor, market tekshiruvi', [COURIER], Roles.MARKET, 409],
  ] as Array<[string, Row[], Roles | undefined, number | 'ok']>)(
    '%s → %s',
    async (_label, rows, role, expected) => {
      const { service } = makeService(rows);
      expect(await statusOf(ensure(service)(PHONE, undefined, role))).toBe(
        expected,
      );
    },
  );

  it('o`zini tahrirlash (exceptId) — takror emas', async () => {
    const { service } = makeService([COURIER]);
    expect(await statusOf(ensure(service)(PHONE, '25'))).toBe('ok');
  });
});

describe('1716000000291 — findByPhoneForAuth faqat xodim', () => {
  it('raqam ham mijozda, ham kuryerda → kuryer', async () => {
    const { service } = makeService([CUSTOMER, COURIER]);
    const user = await service.findByPhoneForAuth(PHONE);
    expect(user).toEqual(expect.objectContaining({ id: '25' }));
  });

  it('raqam faqat mijozda → null', async () => {
    const { service } = makeService([CUSTOMER]);
    expect(await service.findByPhoneForAuth(PHONE)).toBeNull();
  });
});
