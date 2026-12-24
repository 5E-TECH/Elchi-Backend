import { Logger } from '@nestjs/common';
import { defer, NEVER, of } from 'rxjs';
import { Roles } from '@app/common';
import {
  AuthService,
  BRANCH_ASSIGNABLE_ROLES,
  BRANCH_LOOKUP_TIMEOUT_MS,
} from './auth.service';

/**
 * (2026-12-24) Staging'da superadmin login'i 6,8 s edi. Sabab — token
 * yozilishidan oldingi `branch.user.find_by_user` RPC'si: branch-service
 * navbati band bo'lganda 3 s timeout + 1 qayta urinish (≈6,2 s) kutardi,
 * filiali bo'lmaydigan rollar uchun ham.
 */
describe('AuthService — token uchun filial so`rovi (login tezligi)', () => {
  const build = (send: jest.Mock) => {
    const service = new AuthService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { send } as never,
      {} as never,
      {} as never,
    );
    const payloadOf = (user: { id: string; role: string }) =>
      (
        service as unknown as {
          createTokenPayload(u: unknown): Promise<{ branch_id: unknown }>;
        }
      ).createTokenPayload({ ...user, username: 'u', name: 'U' });
    return { payloadOf };
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('filial faqat menejer / registrator / kuryerga (branch-service qoidasi bilan bir)', () => {
    expect([...BRANCH_ASSIGNABLE_ROLES].sort()).toEqual(
      [Roles.COURIER, Roles.MANAGER, Roles.REGISTRATOR].sort(),
    );
  });

  it.each([
    Roles.SUPERADMIN,
    Roles.ADMIN,
    Roles.MARKET,
    Roles.OPERATOR,
    Roles.MARKET_OPERATOR,
    Roles.LOGIST,
    Roles.INVESTOR,
  ])('%s — branch-service so`ralmaydi, branch_id null', async (role) => {
    const send = jest.fn();
    const { payloadOf } = build(send);

    const payload = await payloadOf({ id: '1', role });

    expect(send).not.toHaveBeenCalled();
    expect(payload.branch_id).toBeNull();
  });

  it('menejer — filial tokenga yoziladi', async () => {
    const send = jest.fn(() => of({ data: { branch_id: 7 } }));
    const { payloadOf } = build(send);

    const payload = await payloadOf({ id: '5', role: Roles.MANAGER });

    expect(send).toHaveBeenCalledWith(
      { cmd: 'branch.user.find_by_user' },
      { user_id: '5', requester: { id: '5', roles: ['SUPERADMIN'] } },
    );
    expect(payload.branch_id).toBe('7');
  });

  it('⭐ branch-service javob bermasa — bir marta, 1,5 s dan keyin null (ilgari 3 s × 2)', async () => {
    let subscriptions = 0;
    const send = jest.fn(() =>
      defer(() => {
        subscriptions += 1;
        return NEVER;
      }),
    );
    const { payloadOf } = build(send);

    const started = Date.now();
    const payload = await payloadOf({ id: '9', role: Roles.COURIER });
    const elapsed = Date.now() - started;

    expect(payload.branch_id).toBeNull();
    expect(subscriptions).toBe(1);
    expect(BRANCH_LOOKUP_TIMEOUT_MS).toBe(1500);
    expect(elapsed).toBeGreaterThanOrEqual(BRANCH_LOOKUP_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(2500);
  }, 10_000);
});
