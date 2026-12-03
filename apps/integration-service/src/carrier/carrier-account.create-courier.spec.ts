import { createHash } from 'crypto';
import { of, throwError } from 'rxjs';
import { CARRIER_COURIER_STATUS_DEFAULTS } from '@app/common';
import {
  CARRIER_COURIER_PHONE_TAKEN_MESSAGE,
  CarrierAccountService,
  normalizeUzPhone,
} from './carrier-account.service';

/**
 * (1) «Yangi kuryer» bilan yaratish (2026-12-03, dizayn `carrier1-new`):
 *     kuryer va akkaunt BITTA amalda; akkaunt yozilmasa kuryer o'chiriladi.
 * (2) Akkaunt status lug'ati — admin `PATCH` tekshiruvi va `GET :id`.
 */

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const ROW = () => ({
  id: '11',
  name: 'Samarqand Ekspress',
  courier_user_id: '777',
  api_key_hash: sha256('old'),
  ip_allowlist: null as string[] | null,
  is_active: true,
  rollback_enabled: false,
  status_map: null as unknown,
  createdAt: new Date('2026-12-03T00:00:00Z'),
  updatedAt: new Date('2026-12-03T00:00:00Z'),
});

function makeRepo(over: Record<string, jest.Mock> = {}) {
  return {
    findOne: jest.fn(() => Promise.resolve(null)),
    find: jest.fn(() => Promise.resolve([])),
    create: jest.fn((v: Record<string, unknown>) => ({ ...v })),
    save: jest.fn((v: Record<string, unknown>) =>
      Promise.resolve({ ...ROW(), ...v }),
    ),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    ...over,
  };
}

type IdentityReply = { create?: () => unknown; del?: () => unknown };

function makeService(
  repo = makeRepo(),
  identity: IdentityReply = {},
  hq: unknown = { id: '1', region_id: '10', type: 'HQ' },
) {
  const identityClient = {
    send: jest.fn((pattern: { cmd: string }) => {
      if (pattern.cmd === 'identity.courier.create') {
        return identity.create
          ? (identity.create() as never)
          : of({
              statusCode: 201,
              data: { id: '777', name: 'Samarqand Ekspress Kuryeri' },
            });
      }
      if (pattern.cmd === 'identity.user.delete') {
        return identity.del
          ? (identity.del() as never)
          : of({ statusCode: 200, data: { id: '777' } });
      }
      return throwError(() => new Error(`kutilmagan ${pattern.cmd}`));
    }),
  };
  const branchClient = {
    send: jest.fn((pattern: { cmd: string }) =>
      pattern.cmd === 'branch.find_hq'
        ? of({ statusCode: 200, data: hq })
        : throwError(() => new Error(`kutilmagan ${pattern.cmd}`)),
    ),
  };
  const activityLog = { log: jest.fn(() => Promise.resolve()) };
  const notifier = { send: jest.fn(() => Promise.resolve(true)) };
  const svc = new CarrierAccountService(
    repo as never,
    activityLog as never,
    identityClient as never,
    branchClient as never,
    notifier as never,
  );
  return { svc, repo, identityClient, branchClient, activityLog, notifier };
}

const rpcError = async (p: Promise<unknown>) => {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (
      e as {
        getError?: () => {
          statusCode?: number;
          message?: string;
          data?: { reason?: string } | null;
        };
      }
    ).getError?.();
  }
};

const cmds = (client: { send: jest.Mock }) =>
  client.send.mock.calls.map(([p]) => (p as { cmd: string }).cmd);

const COURIER = {
  phone: '+998 97 214-08-66',
  tariff_home: 30000,
  tariff_center: '25000',
};
const REQUESTER = { id: '1', roles: ['superadmin'] };

describe('normalizeUzPhone', () => {
  it('+998 / 998 / 9 raqam; bo‘sh joy, chiziq, qavs', () => {
    expect(normalizeUzPhone('+998 (97) 214-08-66')).toBe('+998972140866');
    expect(normalizeUzPhone('998972140866')).toBe('+998972140866');
    expect(normalizeUzPhone('972140866')).toBe('+998972140866');
    expect(normalizeUzPhone('+7 999 123 45 67')).toBeNull();
    expect(normalizeUzPhone('+972140866')).toBeNull();
    expect(normalizeUzPhone('abc')).toBeNull();
    expect(normalizeUzPhone(undefined)).toBeNull();
  });
});

describe('CarrierAccountService.create — yangi kuryer bilan', () => {
  it('⭐ kuryer HQ’da (SMS’siz, tarif bilan) yaratiladi, so‘ng akkaunt; kalit bir marta', async () => {
    const { svc, repo, identityClient, branchClient, activityLog } =
      makeService();
    const res = (await svc.create({
      name: 'Samarqand Ekspress',
      courier: COURIER,
      ip_allowlist: ['203.0.113.10'],
      requester: REQUESTER,
    })) as { statusCode: number; data: Record<string, unknown> };

    expect(cmds(branchClient)).toEqual(['branch.find_hq']);
    expect(cmds(identityClient)).toEqual(['identity.courier.create']);
    const [, payload] = identityClient.send.mock.calls[0] as unknown as [
      unknown,
      { dto: Record<string, unknown>; requester: unknown },
    ];
    expect(payload.dto).toMatchObject({
      name: 'Samarqand Ekspress kuryeri',
      phone_number: '+998972140866',
      password_mode: 'manual',
      must_change_password: true,
      tariff_home: 30000,
      tariff_center: 25000,
      region_id: '10',
      branch_id: '1',
    });
    // Parol — siyosatga mos, hech qayerda qaytmaydi.
    expect(String(payload.dto.password)).toMatch(/^Ec[0-9a-f]{36}9$/);
    expect(payload.requester).toEqual(REQUESTER);

    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(repo.save.mock.calls[0][0]).toMatchObject({
      name: 'Samarqand Ekspress',
      courier_user_id: '777',
      ip_allowlist: ['203.0.113.10'],
      is_active: true,
      rollback_enabled: false,
    });
    expect(res.statusCode).toBe(201);
    expect(res.data).toMatchObject({
      courier_user_id: '777',
      courier_name: 'Samarqand Ekspress Kuryeri',
      courier_created: true,
    });
    expect(String(res.data.api_key)).toMatch(/^elc_[0-9a-f]{64}$/);
    expect(JSON.stringify(res.data)).not.toContain(
      String(payload.dto.password),
    );
    // Audit'da kalit va parol yo'q.
    const audit = JSON.stringify(activityLog.log.mock.calls);
    expect(audit).not.toContain(String(res.data.api_key));
    expect(audit).not.toContain(String(payload.dto.password));
    expect(audit).toContain('courier_created');
  });

  it('⭐ courier_id VA courier birga — 400, hech qayerga bormaydi', async () => {
    const { svc, identityClient, branchClient, repo } = makeService();
    const err = await rpcError(
      svc.create({ name: 'X', courier_id: '55', courier: COURIER }),
    );
    expect(err?.statusCode).toBe(400);
    expect(identityClient.send).not.toHaveBeenCalled();
    expect(branchClient.send).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('⭐ telefon / tarif / IP xato — 400, kuryer YARATILMAYDI', async () => {
    for (const bad of [
      { courier: { ...COURIER, phone: '123' } },
      { courier: { ...COURIER, tariff_home: -5 } },
      { courier: { ...COURIER, tariff_center: 'abc' } },
      { courier: { ...COURIER, name: 'x'.repeat(101) } },
      { courier: 'yangi' },
      { courier: COURIER, ip_allowlist: ['not-an-ip'] },
    ]) {
      const { svc, identityClient } = makeService();
      const err = await rpcError(
        svc.create({ name: 'X', ...(bad as Record<string, unknown>) }),
      );
      expect(err?.statusCode).toBe(400);
      expect(identityClient.send).not.toHaveBeenCalled();
    }
  });

  it('⭐ telefon band (identity 409) — 400 courier_phone_taken; boshqa rad — 400 courier_invalid', async () => {
    const taken = makeService(makeRepo(), {
      create: () =>
        throwError(() => ({
          statusCode: 409,
          message: 'Bu telefon raqam allaqachon mavjud',
        })),
    });
    const e1 = await rpcError(
      taken.svc.create({ name: 'X', courier: COURIER }),
    );
    expect(e1).toMatchObject({
      statusCode: 400,
      message: CARRIER_COURIER_PHONE_TAKEN_MESSAGE,
      data: { reason: 'courier_phone_taken' },
    });
    expect(taken.repo.save).not.toHaveBeenCalled();

    const region = makeService(makeRepo(), {
      create: () =>
        throwError(() => ({ statusCode: 400, message: 'Viloyat topilmadi' })),
    });
    const e2 = await rpcError(
      region.svc.create({ name: 'X', courier: COURIER }),
    );
    expect(e2).toMatchObject({
      statusCode: 400,
      message: 'Kuryer yaratilmadi: Viloyat topilmadi',
      data: { reason: 'courier_invalid' },
    });
  });

  it('identity javob bermadi (timeout) — 503, akkaunt yozilmaydi, qayta urinilmaydi', async () => {
    const timeout = new Error('Timeout has occurred');
    timeout.name = 'TimeoutError';
    const { svc, repo, identityClient } = makeService(makeRepo(), {
      create: () => throwError(() => timeout),
    });
    const err = await rpcError(svc.create({ name: 'X', courier: COURIER }));
    expect(err?.statusCode).toBe(503);
    expect(repo.save).not.toHaveBeenCalled();
    expect(cmds(identityClient)).toEqual(['identity.courier.create']);
  });

  it('HQ topilmadi — 503, kuryer yaratilmaydi', async () => {
    const { svc, identityClient } = makeService(makeRepo(), {}, null);
    const err = await rpcError(svc.create({ name: 'X', courier: COURIER }));
    expect(err?.statusCode).toBe(503);
    expect(identityClient.send).not.toHaveBeenCalled();
  });

  it('⭐ akkaunt yozilmadi — yangi kuryer O‘CHIRILADI (yetim qolmaydi), xato qaytadi', async () => {
    const repo = makeRepo({
      save: jest.fn(() => Promise.reject(new Error('db down'))),
    });
    const { svc, identityClient, notifier } = makeService(repo);
    const err = await rpcError(
      svc.create({ name: 'X', courier: COURIER, requester: REQUESTER }),
    );
    expect(err?.statusCode).toBe(500);
    expect(cmds(identityClient)).toEqual([
      'identity.courier.create',
      'identity.user.delete',
    ]);
    expect(identityClient.send.mock.calls[1][1]).toMatchObject({
      id: '777',
      requester: REQUESTER,
    });
    expect(notifier.send).not.toHaveBeenCalled();
  });

  it('⭐ o‘chirish ham yiqildi — admin Telegram (kuryer id bilan), xato baribir qaytadi', async () => {
    const repo = makeRepo({
      save: jest.fn(() =>
        Promise.reject(Object.assign(new Error('dup'), { code: '23505' })),
      ),
    });
    const { svc, notifier } = makeService(repo, {
      del: () => throwError(() => new Error('identity down')),
    });
    const err = await rpcError(svc.create({ name: 'X', courier: COURIER }));
    expect(err?.statusCode).toBe(409);
    expect(notifier.send).toHaveBeenCalledTimes(1);
    const [message] = notifier.send.mock.calls[0] as unknown as [string];
    expect(message).toContain('Kuryer id: 777');
    expect(message).not.toMatch(/elc_/);
  });
});

describe("CarrierAccountService — status lug'ati (admin)", () => {
  it('⭐ PATCH status_map: kanonik shaklda yoziladi, audit eski → yangi', async () => {
    const repo = makeRepo({
      findOne: jest.fn(() => Promise.resolve(ROW())),
    });
    const { svc, activityLog } = makeService(repo);
    await svc.update(
      '11',
      { status_map: { ' DELIVERED ': 'sold', '4': 'cancelled' } },
      REQUESTER,
    );
    expect(repo.update).toHaveBeenCalledWith(
      { id: '11', isDeleted: false },
      { status_map: { delivered: 'sold', '4': 'cancelled' } },
    );
    expect(activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        old_value: { status_map: null },
        new_value: { status_map: { delivered: 'sold', '4': 'cancelled' } },
      }),
    );
  });

  it('null / {} — standartga qaytadi (null yoziladi)', async () => {
    for (const value of [null, {}]) {
      const repo = makeRepo({
        findOne: jest.fn(() =>
          Promise.resolve({ ...ROW(), status_map: { x: 'sold' } }),
        ),
      });
      const { svc } = makeService(repo);
      await svc.update('11', { status_map: value });
      expect(repo.update).toHaveBeenCalledWith(
        { id: '11', isDeleted: false },
        { status_map: null },
      );
    }
  });

  it('⭐ yaroqsiz lug‘at — 400, hech narsa yozilmaydi', async () => {
    for (const bad of [
      { completed: 'paid' },
      { completed: 'partly_sold' },
      ['sold'],
      'sold',
      Object.fromEntries(
        Array.from({ length: 51 }, (_, i) => [`k${i}`, 'ack']),
      ),
    ]) {
      const repo = makeRepo({
        findOne: jest.fn(() => Promise.resolve(ROW())),
      });
      const { svc } = makeService(repo);
      const err = await rpcError(svc.update('11', { status_map: bad }));
      expect(err?.statusCode).toBe(400);
      expect(repo.update).not.toHaveBeenCalled();
    }
  });

  it('GET :id — ko‘rinish + status_map_defaults (kalit hash’i yo‘q)', async () => {
    const repo = makeRepo({
      findOne: jest.fn(() =>
        Promise.resolve({ ...ROW(), status_map: { delivered: 'sold' } }),
      ),
    });
    const { svc } = makeService(repo);
    const res = (await svc.findOne('11')) as { data: Record<string, unknown> };
    expect(res.data).toMatchObject({
      id: '11',
      status_map: { delivered: 'sold' },
      status_map_defaults: CARRIER_COURIER_STATUS_DEFAULTS,
    });
    expect(JSON.stringify(res.data)).not.toContain(sha256('old'));
  });
});
