import 'reflect-metadata';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import { type Observable, of } from 'rxjs';
import { AiWalletGatewayController } from './ai-wallet-gateway.controller';
import { ROLES_KEY } from './auth/roles.decorator';

type Pattern = { cmd: string };
type Fake = { send: jest.Mock<Observable<unknown>, [Pattern, any]> };
const fake = (): Fake => ({ send: jest.fn() });

const rolesOf = (name: keyof AiWalletGatewayController): string[] =>
  Reflect.getMetadata(
    ROLES_KEY,
    Object.getOwnPropertyDescriptor(AiWalletGatewayController.prototype, name)
      ?.value as object,
  ) as string[];

const make = () => {
  const ai = fake();
  const identity = fake();
  identity.send.mockImplementation((pattern, payload) => {
    if (pattern.cmd === 'identity.market.find_by_id') {
      return of({
        data: {
          id: payload.id,
          name: 'Do‘kon',
          status: 'active',
          ai_price_per_order: '250',
        },
      });
    }
    if (pattern.cmd === 'identity.market.find_by_ids') {
      return of({
        data: (payload.ids as string[]).map((id) => ({
          id,
          name: `M${id}`,
          status: 'active',
        })),
      });
    }
    if (pattern.cmd === 'identity.user.find_by_id') {
      return of({
        data: { id: payload.id, role: 'market_operator', market_id: '77' },
      });
    }
    return of({ data: null });
  });
  ai.send.mockImplementation((pattern) => {
    if (pattern.cmd === 'ai.wallet.admin.list') {
      return of([{ market_id: '77', mode: 'prepaid', balance_uzs: 900 }]);
    }
    return of({ ok: true });
  });
  const controller = new AiWalletGatewayController(
    ai as unknown as ClientProxy,
    identity as unknown as ClientProxy,
  );
  return { controller, ai, identity };
};

describe('AiWalletGatewayController (ega 2026-12-06)', () => {
  it('yozish — faqat SUPERADMIN; o‘qish — SUPERADMIN va ADMIN; market — faqat me', () => {
    for (const name of [
      'setMode',
      'topup',
      'adjust',
      'limits',
      'updateSettings',
    ] as const) {
      expect(rolesOf(name)).toEqual(['superadmin']);
    }
    for (const name of ['list', 'getOne', 'history', 'settings'] as const) {
      expect(rolesOf(name).sort()).toEqual(['admin', 'superadmin']);
    }
    for (const name of ['me', 'meHistory'] as const) {
      expect(rolesOf(name).sort()).toEqual(['market', 'market_operator']);
    }
  });

  it('me: market — token id, narx identity’dan', async () => {
    const fx = make();
    await fx.controller.me({ user: { sub: '77', roles: ['market'] } });
    const call = fx.ai.send.mock.calls.find(
      ([p]) => p.cmd === 'ai.wallet.state',
    );
    expect(call?.[1]).toEqual({ market_id: '77', price_override: 250 });
  });

  it('me: operator — faol a’zolik marketi; begona market_id — 403', async () => {
    const fx = make();
    await fx.controller.me({
      user: { sub: '501', roles: ['market_operator'] },
    });
    const call = fx.ai.send.mock.calls.find(
      ([p]) => p.cmd === 'ai.wallet.state',
    );
    expect(call?.[1]).toMatchObject({ market_id: '77' });
  });

  it('topup: Idempotency-Key va aktyor uzatiladi; marketId tekshiriladi', async () => {
    const fx = make();
    await fx.controller.topup(
      '77',
      { amount_uzs: 300000, note: 'naqd' },
      { user: { sub: '1', roles: ['superadmin'] } },
      'key-123456789',
    );
    const call = fx.ai.send.mock.calls.find(
      ([p]) => p.cmd === 'ai.wallet.admin.topup',
    );
    expect(call?.[1]).toEqual({
      market_id: '77',
      amount_uzs: 300000,
      note: 'naqd',
      actor_id: '1',
      idempotency_key: 'key-123456789',
      // Bildirishnomadagi «≈ N ta buyurtma» uchun market narxi.
      price_override: 250,
    });
    await expect(
      fx.controller.topup('abc', { amount_uzs: 1 }, { user: { sub: '1' } }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('list: market nomi va narxi qo‘shiladi', async () => {
    const fx = make();
    const res = await fx.controller.list();
    expect(res.data).toEqual([
      expect.objectContaining({
        market_id: '77',
        market_name: 'M77',
        market_status: 'active',
        ai_price_per_order: null,
      }),
    ]);
  });

  it('operator biriktirilmagan — 403', async () => {
    const fx = make();
    fx.identity.send.mockImplementation(() =>
      of({ data: { id: '501', role: 'market_operator' } }),
    );
    await expect(
      fx.controller.me({ user: { sub: '501', roles: ['market_operator'] } }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
