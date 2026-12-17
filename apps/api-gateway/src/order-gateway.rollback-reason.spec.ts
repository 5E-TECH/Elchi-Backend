import { BadRequestException } from '@nestjs/common';
import { of } from 'rxjs';
import { OrderGatewayController } from './order-gateway.controller';

/**
 * Ega 2026-12-18 (qaytarish 3-bosqich): `POST /orders/rollback/:id` — sabab
 * MAJBURIY (yopiq ro'yxat + «Boshqa» izoh bilan). Sababsiz so'rov
 * order-service'ga umuman yetmaydi (kassa tegilmaydi).
 */
describe('POST /orders/rollback/:id — qaytarish sababi', () => {
  const make = () => {
    const orderClient = { send: jest.fn(() => of({ ok: true })) };
    const controller = new OrderGatewayController(
      orderClient as never,
      { send: jest.fn(() => of({})) } as never,
      { send: jest.fn(() => of({})) } as never,
      { send: jest.fn(() => of({})) } as never,
    );
    return { controller, orderClient };
  };
  const req = {
    user: { sub: '25', username: 'm', roles: ['manager'], branch_id: '7' },
    headers: {},
  } as never;

  it.each([
    ['sababsiz', {}, 'Qaytarish sababini tanlang'],
    ['noma`lum kod', { reason: 'x' }, "Noto'g'ri qaytarish sababi"],
    [
      '«Boshqa» izohsiz',
      { reason: 'other', reason_comment: '  ' },
      '«Boshqa» sababini yozing (kamida 3 belgi)',
    ],
  ])('⭐ %s — 400, order-service chaqirilmaydi', (_label, dto, message) => {
    const { controller, orderClient } = make();
    let error: unknown;
    try {
      void controller.rollbackOrder('81', dto as never, req);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).message).toBe(message);
    expect(orderClient.send).not.toHaveBeenCalled();
  });

  it('sabab bilan — dto (kod + izoh) order-service’ga o‘zgarishsiz boradi', async () => {
    const { controller, orderClient } = make();
    await controller.rollbackOrder(
      '81',
      {
        reason: 'other',
        reason_comment: 'Mijoz ertaga oladi',
        target_status: 'cancelled',
      } as never,
      req,
    );
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.rollback_waiting' },
      expect.objectContaining({
        id: '81',
        dto: {
          reason: 'other',
          reason_comment: 'Mijoz ertaga oladi',
          target_status: 'cancelled',
        },
      }),
    );
  });
});
