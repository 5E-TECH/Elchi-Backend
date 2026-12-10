import * as bcrypt from 'bcryptjs';
import { JwtService } from '@nestjs/jwt';
import { RpcException } from '@nestjs/microservices';
import { of } from 'rxjs';
import { FindOperator } from 'typeorm';
import { Roles, Status, requestContext } from '@app/common';
import {
  BcryptEncryption,
  PASSWORD_LOGIN_DISABLED,
} from '../../../../libs/common/helpers/bcrypt';
import { AuthService } from './auth.service';
import type { LoginThrottleService } from './login-throttle.service';

/**
 * Migratsiya 1716000000291 (Rizo e2e, 2026-12-10): bitta raqam bir vaqtda
 * XODIMDA (kuryer, market ...) ham, MIJOZDA ham bo'la oladi — alohida
 * qatorlar. Parol bilan kirish FAQAT xodim qatorini ko'radi (BeePost bilan
 * bir xil): mijoz qatori qo'shilgani kuryer login'iga ta'sir qilmaydi, mijoz
 * esa parol bilan kirmaydi (faqat OTP).
 */

type Row = Record<string, unknown>;

const PHONE = '+998900000011';
const PASSWORD = 'Kuchli-Parol-2026';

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

function setup(rows: Row[]) {
  const users = {
    findOne: jest.fn(({ where }: { where: Row }) => {
      const found = rows.find((row) => matches(row, where));
      return Promise.resolve(found ? { ...found } : null);
    }),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    manager: {
      transaction: jest.fn(),
    },
  };
  const sessions = {
    open: jest.fn((user: { id: string }) =>
      Promise.resolve({ id: `session-${user.id}` }),
    ),
    isKnownDevice: jest.fn(() => Promise.resolve(false)),
  };
  const throttle = {
    activeLock: jest.fn(() => Promise.resolve(null)),
    recordFailure: jest.fn(() => Promise.resolve({ locked: [] })),
    reset: jest.fn(() => Promise.resolve()),
  };
  const bcryptService = new BcryptEncryption();
  const compareDummy = jest.spyOn(bcryptService, 'compareDummy');
  const env: Record<string, string> = {
    ACCESS_TOKEN_KEY: 'a'.repeat(48),
    REFRESH_TOKEN_KEY: 'r'.repeat(48),
    OTP_HASH_SECRET: 'h'.repeat(32),
  };
  const service = new AuthService(
    users as never,
    new JwtService({ secret: env.ACCESS_TOKEN_KEY }),
    { get: (key: string) => env[key] } as never,
    bcryptService,
    { send: jest.fn(() => of({ data: { branch_id: null } })) } as never,
    { log: jest.fn(() => Promise.resolve()) } as never,
    sessions as never,
    undefined,
    throttle as unknown as LoginThrottleService,
  );
  jest
    .spyOn(
      (service as unknown as { logger: { warn: () => void } }).logger,
      'warn',
    )
    .mockImplementation(() => undefined);
  const login = (phone: string, password: string) =>
    requestContext.run({ traceId: 't', ip: '203.0.113.7' }, () =>
      service.login({ phone_number: phone, password }),
    );
  return { users, sessions, throttle, compareDummy, login };
}

const row = (over: Row): Row => ({
  name: 'TEST',
  username: null,
  phone_number: PHONE,
  status: Status.ACTIVE,
  isDeleted: false,
  refresh_token: null,
  session_epoch: 0,
  must_change_password: false,
  ...over,
});

const COURIER = row({
  id: '25',
  name: 'TEST kuryer',
  role: Roles.COURIER,
  password: bcrypt.hashSync(PASSWORD, 12),
});
const CUSTOMER = row({
  id: '900',
  name: 'TEST mijoz',
  role: Roles.CUSTOMER,
  password: PASSWORD_LOGIN_DISABLED,
});

async function rpcError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('xato kutilgan edi');
}

jest.setTimeout(30_000);

describe('1716000000291 — parol login faqat xodim qatorini ko`radi', () => {
  it.each([
    ['mijoz qatori OLDIN (kichik id)', [{ ...CUSTOMER, id: '7' }, COURIER]],
    ['mijoz qatori KEYIN', [COURIER, CUSTOMER]],
  ])(
    '⭐ raqam ham kuryerda, ham mijozda (%s) → kuryer avvalgidek kiradi',
    async (_label, rows) => {
      const t = setup(rows);
      const res = (await t.login(PHONE, PASSWORD)) as {
        user?: { id?: string; role?: string };
      };
      expect(res.user).toEqual(
        expect.objectContaining({ id: '25', role: Roles.COURIER }),
      );
      expect(t.sessions.open).toHaveBeenCalledTimes(1);
      expect(t.throttle.reset).toHaveBeenCalledTimes(1);
      // Qidiruv FAQAT xodimlar orasida.
      const where = (
        t.users.findOne.mock.calls[0] as unknown as [{ where: Row }]
      )[0].where;
      expect(where).toEqual(
        expect.objectContaining({ phone_number: PHONE, isDeleted: false }),
      );
      expect(where.role).toBeInstanceOf(FindOperator);
      expect((where.role as FindOperator<unknown>).type).toBe('not');
      expect((where.role as FindOperator<unknown>).value).toBe(Roles.CUSTOMER);
    },
  );

  it('kuryerning noto`g`ri paroli — 401 (mijoz qatoriga o`tib ketmaydi)', async () => {
    const t = setup([COURIER, CUSTOMER]);
    const error = await rpcError(t.login(PHONE, 'Notogri-Parol-1'));
    expect(error).toMatchObject({ statusCode: 401 });
    expect(t.sessions.open).not.toHaveBeenCalled();
    expect(t.throttle.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('raqam FAQAT mijozda — 401, noma`lum telefon kabi (soxta bcrypt)', async () => {
    const t = setup([CUSTOMER]);
    const error = await rpcError(t.login(PHONE, PASSWORD));
    expect(error).toMatchObject({ statusCode: 401 });
    expect(t.compareDummy).toHaveBeenCalledTimes(1);
    expect(t.sessions.open).not.toHaveBeenCalled();
  });
});
