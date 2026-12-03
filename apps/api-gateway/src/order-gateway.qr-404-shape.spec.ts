import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { OrderGatewayController } from './order-gateway.controller';

/**
 * QR 404 diagnostikasi (prod o'lchovi 2026-12-03): `GET /orders/qr-code/:token`
 * «topilmadi» bo'lsa — logga kodning SHAKLI (uzunlik, tur, registr), so'rovchi
 * roli va id'si; kodning o'zi yozilmaydi. 403 va muvaffaqiyat — yozilmaydi.
 */
const HQ_BRANCH_ID = '1';
const OWN_BRANCH_ID = '5';
const FOREIGN_BRANCH_ID = '6';
const TRUNCATED = '7b2f4c6d8e0a1b2c3d4e5'; // 21 hex — boshi tushib qolgan token

const RPC_404 = { statusCode: 404, message: 'Buyurtma topilmadi' };

function makeClient(handlers: Record<string, unknown> = {}) {
  return {
    send: jest.fn((pattern: { cmd: string }) => {
      const handler = handlers[pattern.cmd];
      if (handler === RPC_404) return throwError(() => RPC_404);
      return of(handler ?? { statusCode: 200, data: null });
    }),
  };
}

function setup(order: Record<string, unknown>) {
  const branch = makeClient({
    'branch.find_hq': { statusCode: 200, data: { id: HQ_BRANCH_ID } },
  });
  const controller = new OrderGatewayController(
    makeClient(order) as any,
    makeClient() as any,
    makeClient() as any,
    branch as any,
  );
  const warn = jest
    .spyOn((controller as any).logger, 'warn')
    .mockImplementation(() => undefined);
  return { controller, warn };
}

const user = (sub: string, roles: string[], branchId?: string) =>
  ({
    user: {
      sub,
      username: 'u',
      roles,
      ...(branchId ? { branch_id: branchId } : {}),
    },
  }) as any;

const notFoundLogs = (warn: jest.SpyInstance) =>
  warn.mock.calls.filter(
    ([entry]) =>
      (entry as { event?: string } | undefined)?.event ===
      'qr_lookup_not_found',
  );

describe('GET /orders/qr-code/:token — 404 shakli logga (2026-12-03)', () => {
  it('yengil qidiruv 404 — bitta yozuv: shakl, rol, user_id; token yo`q', async () => {
    const { controller, warn } = setup({ 'order.find_by_qr_light': RPC_404 });

    await expect(
      controller.findByQrCode(
        TRUNCATED,
        user('42', ['registrator'], HQ_BRANCH_ID),
        'light',
      ),
    ).rejects.toEqual(RPC_404);

    const logs = notFoundLogs(warn);
    expect(logs).toHaveLength(1);
    expect(logs[0][0]).toEqual({
      msg: 'QR lookup not found',
      event: 'qr_lookup_not_found',
      scan_code: {
        len: 21,
        kind: 'hex_short',
        letter_case: 'lower',
        has_space: false,
        non_ascii: false,
      },
      view: 'light',
      roles: ['registrator'],
      user_id: '42',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TRUNCATED);
  });

  it('cheklangan so`rovchi (doira AVVAL to`liq qatordan) — 404 bir marta yoziladi', async () => {
    const { controller, warn } = setup({ 'order.find_by_qr': RPC_404 });

    await expect(
      controller.findByQrCode(
        TRUNCATED,
        user('50', ['manager'], OWN_BRANCH_ID),
        'light',
      ),
    ).rejects.toEqual(RPC_404);

    expect(notFoundLogs(warn)).toHaveLength(1);
    expect(notFoundLogs(warn)[0][0]).toMatchObject({
      view: 'light',
      roles: ['manager'],
    });
  });

  it('begona filial (403) va topilgan buyurtma — yozilmaydi', async () => {
    const foreign = {
      id: '77',
      market_id: '201',
      branch_id: FOREIGN_BRANCH_ID,
      holder_branch_id: FOREIGN_BRANCH_ID,
    };
    const { controller, warn } = setup({
      'order.find_by_qr': { statusCode: 200, data: foreign },
      'order.find_by_qr_light': { statusCode: 200, data: { id: '77' } },
    });

    await expect(
      controller.findByQrCode(
        'aaaaaaaaaaaaaaaaaaaaaaa1',
        user('50', ['manager'], OWN_BRANCH_ID),
        'light',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.findByQrCode(
        'aaaaaaaaaaaaaaaaaaaaaaa1',
        user('1', ['superadmin']),
        'light',
      ),
    ).resolves.toMatchObject({ data: { id: '77' } });

    expect(notFoundLogs(warn)).toHaveLength(0);
  });
});
