/** Sof birlik testi: `bcrypt` native moduli kerak emas. */
jest.mock('bcrypt', () => ({}), { virtual: true });

import { RpcException } from '@nestjs/microservices';
import { Roles } from '@app/common';
import { publicErrorData } from '@app/common/filters/public-error-fields';
import { UserServiceService } from '../user-service.service';
import { TariffLimitsService } from './tariff-limits.service';

/**
 * Tarif chegarasi foydalanuvchi yaratish / tahrirlash yo'llariga ulangani
 * (ega 2026-12-24). SQL va migratsiya — `tariff-limits.pg.spec.ts`.
 * Eng katta sotuvchi 60 000 / 40 000; eng kichik market 55 000 / 35 000 +
 * vaqtincha qoplash 5 000 / 5 000.
 */
type Row = Record<string, unknown>;

const ADMIN = { id: '1', roles: ['admin'] };
const MANAGER = { id: '7', roles: ['manager'] };
const PARTNER = { id: 'partner:3', roles: ['superadmin'] };

const limitRows = (sql: string) =>
  sql.includes('covered_loss_home')
    ? [
        { mode: 'home', amount: 60000, name: 'Market A' },
        { mode: 'center', amount: 40000, name: 'Market A' },
      ]
    : [
        { mode: 'home', amount: 60000, name: 'Menejer A' },
        { mode: 'center', amount: 40000, name: 'Menejer A' },
      ];

const LOW_MARKET: Row = {
  id: '37',
  role: Roles.MARKET,
  name: 'Market A',
  phone_number: '+998901112233',
  username: 'market_37',
  status: 'active',
  isDeleted: false,
  tariff_home: 55000,
  tariff_center: 35000,
  covered_loss_home: 5000,
  covered_loss_center: 5000,
};

function makeService(target: Row = LOW_MARKET) {
  const saved: Row[] = [];
  const service = Object.create(UserServiceService.prototype) as Row &
    UserServiceService;
  Object.assign(service, {
    users: {
      findOne: jest.fn(() => Promise.resolve({ ...target })),
      find: jest.fn(() => Promise.resolve([{ ...target }])),
      create: jest.fn((row: Row) => ({ ...row })),
      save: jest.fn((row: Row) => {
        saved.push({ ...row });
        return Promise.resolve({ id: '900', ...row });
      }),
    },
    tariffLimits: new TariffLimitsService({
      query: (sql: string) => Promise.resolve(limitRows(sql)),
    } as never),
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    activityLog: {
      log: jest.fn().mockResolvedValue(undefined),
      logChange: jest.fn().mockResolvedValue(undefined),
    },
    syncUserToSearch: jest.fn().mockResolvedValue(undefined),
    ensurePhoneUnique: jest.fn().mockResolvedValue(undefined),
    ensureUsernameUnique: jest.fn().mockResolvedValue(undefined),
    assertPasswordPolicy: jest.fn(),
    bcryptEncryption: { encrypt: jest.fn().mockResolvedValue('hash') },
    generateGroupToken: jest.fn(() => 'tg-token'),
    ensureCreatedUserCashboxOrCompensate: jest
      .fn()
      .mockResolvedValue(undefined),
  });
  return { service, saved };
}

const rpcError = async (promise: Promise<unknown>) => {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RpcException);
  return (error as RpcException).getError() as {
    statusCode: number;
    message: string;
  };
};

const marketDto = (over: Row = {}) =>
  ({
    name: 'Yangi market',
    phone_number: '+998901234567',
    username: 'market_new',
    password: 'Str0ng!Passw0rd',
    password_mode: 'manual',
    default_tariff: 'center',
    ...over,
  }) as never;

describe('Tarif chegarasi — foydalanuvchi yo`llari', () => {
  it('⭐ yangi market past tarif bilan saqlanmaydi; xato maydoni gateway`dan o`tadi', async () => {
    const { service, saved } = makeService();
    const error = await rpcError(
      service.createMarket(
        marketDto({ tariff_home: 60000, tariff_center: 35000 }),
        ADMIN,
      ),
    );
    expect(error.statusCode).toBe(400);
    expect(publicErrorData(error)).toEqual({
      reason: 'tariff_below_share',
      details: { tariff_center: expect.stringContaining('40 000') },
    });
    expect(saved).toHaveLength(0);
  });

  it('⭐ hamkor tarifsiz ochgan market eng kam narxni oladi, qoplashsiz', async () => {
    const { service, saved } = makeService();
    await service.createMarket(marketDto(), PARTNER);
    expect(saved.at(-1)).toMatchObject({
      tariff_home: 60000,
      tariff_center: 40000,
    });
    expect(saved.at(-1)?.covered_loss_center ?? 0).toBe(0);
  });

  it('hamkor va menejer xatosida sotuvchi nomi yo`q', async () => {
    for (const requester of [PARTNER, MANAGER]) {
      const { service } = makeService();
      Object.assign(service, {
        assertRequesterCanCreateMarket: jest.fn(),
        assertManagerCanCreateMarket: jest.fn(),
      });
      const promise = service.createMarket(
        marketDto({ tariff_home: 1, tariff_center: 1 }),
        requester,
      );
      expect((await rpcError(promise)).message).not.toContain('Menejer A');
    }
  });

  it.each(['updateUser', 'updateMarket'] as const)(
    '⭐ %s: o`zgarmagan past tarif saqlanadi, ko`tarilgani qoplashni tugatadi, past yangisi 400',
    async (method) => {
      const same = makeService();
      await same.service[method](
        '37',
        { tariff_home: 55000, tariff_center: 35000 },
        ADMIN,
      );
      expect(same.saved.at(-1)).toMatchObject({
        covered_loss_home: 5000,
        covered_loss_center: 5000,
      });

      const raised = makeService();
      const reply = await raised.service[method](
        '37',
        { tariff_center: 40000 },
        ADMIN,
      );
      expect(raised.saved.at(-1)).toMatchObject({
        tariff_center: 40000,
        covered_loss_center: 0,
        covered_loss_home: 5000,
      });
      // Qoplash umumiy javobda ko'rinmaydi.
      expect(JSON.stringify(reply)).not.toContain('covered_loss');

      const low = makeService();
      const error = await rpcError(
        low.service[method]('37', { tariff_center: 38000 }, ADMIN),
      );
      expect(error.statusCode).toBe(400);
      expect(low.saved).toHaveLength(0);
    },
  );

  it('⭐ menejer / kuryer tarifi marketdan oshib ketolmaydi; oylikdagi kuryer cheklanmaydi', async () => {
    const seller = (over: Row) => ({
      ...LOW_MARKET,
      id: '40',
      tariff_home: 45000,
      tariff_center: 30000,
      compensation_mode: 'per_order',
      ...over,
    });
    for (const role of [Roles.MANAGER, Roles.COURIER]) {
      const { service, saved } = makeService(seller({ role }));
      const error = await rpcError(
        service.updateUser('40', { tariff_center: 45000 }, ADMIN),
      );
      expect(publicErrorData(error)?.reason).toBe('tariff_above_market');
      expect(saved).toHaveLength(0);
      await service.updateUser('40', { tariff_center: 40000 }, ADMIN);
      expect(saved).toHaveLength(1);
    }
    const salaried = makeService(
      seller({ role: Roles.COURIER, compensation_mode: 'salary_only' }),
    );
    await salaried.service.updateUser('40', { tariff_center: 90000 }, ADMIN);
    expect(salaried.saved).toHaveLength(1);
  });
});
