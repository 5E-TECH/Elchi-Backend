import { JwtService } from '@nestjs/jwt';
import { RpcException } from '@nestjs/microservices';
import { BOT_CASHIER_CLAIM, Roles, Status } from '@app/common';
import { AuthService } from './auth/auth.service';
import {
  BOT_CASHIER_FORBIDDEN_MESSAGE,
  BOT_CASHIER_ROLE_MESSAGE,
  UserServiceService,
} from './user-service.service';

/**
 * Bot kassir yordamchisi (ega 2026-12-07) — identity qismi:
 *   - `bot_cashier_enabled` ni FAQAT superadmin o'zgartiradi (admin — 403,
 *     admin o'zini ham), faqat admin/superadmin xodimga (boshqa rol — 400);
 *     audit izida eski/yangi qiymat;
 *   - `identity.telegram.resolve` aktorga `bot_cashier_enabled` beradi (faqat
 *     yoqilgan admin/superadmin — true);
 *   - bot tokeniga `bot_cashier: true` claim faqat yoqilgan admin/superadmin.
 */
type Row = Record<string, unknown>;

const SUPERADMIN = { id: '1', roles: [Roles.SUPERADMIN] };
const ADMIN = { id: '2', roles: [Roles.ADMIN] };

const adminRow = (over: Row = {}): Row => ({
  id: '7',
  role: Roles.ADMIN,
  name: 'Kassir Admin',
  phone_number: '+998900000007',
  status: Status.ACTIVE,
  isDeleted: false,
  bot_cashier_enabled: false,
  session_epoch: 0,
  ...over,
});

function makeService(target: Row) {
  const saved: Row[] = [];
  const activityLog = {
    log: jest.fn().mockResolvedValue(undefined),
    logChange: jest.fn().mockResolvedValue(undefined),
  };
  const service = Object.create(UserServiceService.prototype) as Row &
    UserServiceService;
  Object.assign(service, {
    users: {
      findOne: jest.fn(() => Promise.resolve({ ...target })),
      find: jest.fn(() => Promise.resolve([{ ...target }])),
      save: jest.fn((row: Row) => {
        saved.push(row);
        return Promise.resolve({ ...row });
      }),
    },
    logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    activityLog,
    syncUserToSearch: jest.fn().mockResolvedValue(undefined),
    ensurePhoneUnique: jest.fn().mockResolvedValue(undefined),
  });
  return { service, saved, activityLog };
}

const rpcError = async (promise: Promise<unknown>) => {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RpcException);
  return (error as RpcException).getError() as {
    statusCode?: number;
    message?: string;
  };
};

describe('Bot kassir yordamchisi — bot_cashier_enabled (identity.user.update)', () => {
  it('⭐ superadmin adminga yoqadi va o`chiradi; audit izida eski/yangi qiymat', async () => {
    const on = makeService(adminRow());
    await on.service.updateUser('7', { bot_cashier_enabled: true }, SUPERADMIN);
    expect(on.saved.at(-1)).toMatchObject({ bot_cashier_enabled: true });
    expect(on.activityLog.logChange).toHaveBeenCalledWith(
      expect.objectContaining({
        old_value: expect.objectContaining({ bot_cashier_enabled: false }),
        new_value: expect.objectContaining({ bot_cashier_enabled: true }),
      }),
    );

    const off = makeService(adminRow({ bot_cashier_enabled: true }));
    await off.service.updateUser(
      '7',
      { bot_cashier_enabled: false },
      SUPERADMIN,
    );
    expect(off.saved.at(-1)).toMatchObject({ bot_cashier_enabled: false });
  });

  it('superadmin o`ziga ham yoqa oladi', async () => {
    const { service, saved } = makeService(
      adminRow({ id: '1', role: Roles.SUPERADMIN }),
    );
    await service.updateUser('1', { bot_cashier_enabled: true }, SUPERADMIN);
    expect(saved.at(-1)).toMatchObject({ bot_cashier_enabled: true });
  });

  it('⭐ admin o`zini yoqa olmaydi (my-profile ham shu yo`l) — 403, hech narsa saqlanmaydi', async () => {
    const { service, saved } = makeService(adminRow({ id: '2' }));
    const error = await rpcError(
      service.updateUser('2', { bot_cashier_enabled: true }, ADMIN),
    );
    expect(error).toMatchObject({
      statusCode: 403,
      message: BOT_CASHIER_FORBIDDEN_MESSAGE,
    });
    expect(saved).toHaveLength(0);
  });

  it('admin boshqa adminni ham yoqa olmaydi — 403', async () => {
    const { service, saved } = makeService(adminRow());
    expect(
      await rpcError(
        service.updateUser('7', { bot_cashier_enabled: true }, ADMIN as never),
      ),
    ).toMatchObject({ statusCode: 403 });
    expect(saved).toHaveLength(0);
  });

  it.each([Roles.COURIER, Roles.MANAGER, Roles.MARKET])(
    '⭐ %s xodimga — 400 (faqat admin/superadmin uchun)',
    async (role) => {
      const { service, saved } = makeService(adminRow({ role }));
      expect(
        await rpcError(
          service.updateUser(
            '7',
            { bot_cashier_enabled: true },
            SUPERADMIN as never,
          ),
        ),
      ).toMatchObject({ statusCode: 400, message: BOT_CASHIER_ROLE_MESSAGE });
      expect(saved).toHaveLength(0);
    },
  );
});

describe('Bot kassir yordamchisi — identity.telegram.resolve', () => {
  const make = (rows: Row[]) => {
    const svc = Object.create(
      UserServiceService.prototype,
    ) as UserServiceService;
    Object.assign(svc, {
      users: { find: jest.fn().mockResolvedValue(rows) },
      logger: { warn: jest.fn() },
    });
    return svc;
  };
  const row = (over: Row = {}): Row => ({
    id: '7',
    role: Roles.ADMIN,
    status: Status.ACTIVE,
    market_id: null,
    region_id: null,
    telegram_id: '5550007',
    bot_cashier_enabled: true,
    ...over,
  });

  it('⭐ yoqilgan admin va superadmin — true', async () => {
    for (const role of [Roles.ADMIN, Roles.SUPERADMIN]) {
      const res = await make([row({ role })]).telegramResolve({
        telegram_id: '5550007',
      });
      expect(res.data).toEqual(
        expect.objectContaining({ user_id: '7', bot_cashier_enabled: true }),
      );
    }
  });

  it('⭐ o`chiq admin — false; boshqa rol bayroq bilan ham — false', async () => {
    const off = await make([
      row({ bot_cashier_enabled: false }),
    ]).telegramResolve({ telegram_id: '5550007' });
    expect(off.data).toEqual(
      expect.objectContaining({ bot_cashier_enabled: false }),
    );
    for (const role of [Roles.COURIER, Roles.MANAGER, Roles.MARKET]) {
      const res = await make([row({ role })]).telegramResolve({
        telegram_id: '5550007',
      });
      expect(res.data).toEqual(
        expect.objectContaining({ bot_cashier_enabled: false }),
      );
    }
  });
});

describe('Bot kassir yordamchisi — bot tokeni claim', () => {
  const make = (row: Row) => {
    const jwtService = new JwtService({ secret: 'k' });
    const svc = Object.create(AuthService.prototype) as AuthService;
    Object.assign(svc, {
      users: {
        find: jest.fn().mockResolvedValue([row]),
        findOne: jest.fn().mockResolvedValue(row),
      },
      jwtService,
      activityLog: { log: jest.fn().mockResolvedValue(undefined) },
      configService: { get: () => undefined },
      resolveBranchId: () => Promise.resolve(null),
    });
    const claims = async () =>
      jwtService.verify<Record<string, unknown>>(
        (await svc.telegramAccessToken('5550007', 'bot')).accessToken,
      );
    return { claims };
  };
  const row = (over: Row = {}): Row => ({
    id: '7',
    username: 'kassir',
    name: 'Kassir Admin',
    role: Roles.ADMIN,
    status: Status.ACTIVE,
    telegram_id: '5550007',
    must_change_password: false,
    bot_cashier_enabled: true,
    ...over,
  });

  it('⭐ yoqilgan admin — bot_cashier: true', async () => {
    expect((await make(row()).claims())[BOT_CASHIER_CLAIM]).toBe(true);
  });

  it('⭐ o`chiq admin va boshqa rol — claim YO`Q', async () => {
    expect(
      await make(row({ bot_cashier_enabled: false })).claims(),
    ).not.toHaveProperty(BOT_CASHIER_CLAIM);
    for (const role of [Roles.COURIER, Roles.MANAGER, Roles.MARKET]) {
      expect(await make(row({ role })).claims()).not.toHaveProperty(
        BOT_CASHIER_CLAIM,
      );
    }
  });
});

describe('Bot kassir yordamchisi — superadmin uchun sukut yoqiq (ega 2026-12-16)', () => {
  const seedService = (existingSuperadmin: Row | null) => {
    const created: Row[] = [];
    const service = Object.create(UserServiceService.prototype) as Row &
      UserServiceService;
    Object.assign(service, {
      configService: {
        get: jest.fn(
          (key: string) =>
            ({
              SUPERADMIN_NAME: 'Super Admin',
              SUPERADMIN_PHONE_NUMBER: '+998900000000',
              SUPERADMIN_PASSWORD: 'seed-password-123',
            })[key],
        ),
      },
      bcryptEncryption: { encrypt: jest.fn().mockResolvedValue('hashed') },
      users: {
        findOne: jest.fn().mockResolvedValue(existingSuperadmin),
        create: jest.fn((row: Row) => ({ ...row })),
        save: jest.fn((row: Row) => {
          created.push(row);
          return Promise.resolve({ id: '1', ...row });
        }),
      },
      syncUserToSearch: jest.fn().mockResolvedValue(undefined),
    });
    return { service, created };
  };

  it('⭐ seed yaratgan yangi superadmin — bot_cashier_enabled: true', async () => {
    const { service, created } = seedService(null);
    await service.onModuleInit();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      role: Roles.SUPERADMIN,
      bot_cashier_enabled: true,
    });
  });

  it('superadmin bor bo`lsa seed hech narsa yaratmaydi (mavjudlari — mig 295)', async () => {
    const { service, created } = seedService(
      adminRow({ id: '1', role: Roles.SUPERADMIN }),
    );
    await service.onModuleInit();
    expect(created).toHaveLength(0);
  });

  it('superadmin o`ziga o`chira oladi — sukut majburiy emas', async () => {
    const { service, saved } = makeService(
      adminRow({ id: '1', role: Roles.SUPERADMIN, bot_cashier_enabled: true }),
    );
    await service.updateUser('1', { bot_cashier_enabled: false }, SUPERADMIN);
    expect(saved.at(-1)).toMatchObject({ bot_cashier_enabled: false });
  });
});
