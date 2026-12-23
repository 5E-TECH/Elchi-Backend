import { RpcException } from '@nestjs/microservices';
import type { DataSource } from 'typeorm';
import { ServiceSwitchService } from './service-switch.service';

/**
 * Elchi Tezkor (BE-03 PR-A) — pauza kalitlari kirish tekshiruvi (DB'siz).
 * Faol oyna, takroriy pauza (409) va tugatish — `dispatch-core.pg.spec.ts`.
 */
const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgan edi');
};

describe('ServiceSwitchService — kirish', () => {
  const transaction = jest.fn();
  const service = new ServiceSwitchService({
    getMetadata: () => ({ tablePath: 'dispatch_schema.service_switch' }),
    transaction,
  } as unknown as DataSource);
  const base = {
    scope: 'all',
    reason_internal: 'Kuryerlar yetishmayapti',
    public_text_key: 'high_demand',
    requester: { id: '9', role: 'senior_dispatcher' },
  };

  it.each([
    ['scope', { scope: 'city' }],
    ['district_id', { scope: 'district' }],
    ['district_id', { scope: 'all', district_id: '5' }],
    ['reason_internal', { reason_internal: '  a ' }],
    ['reason_internal', { reason_internal: 'x'.repeat(1001) }],
    ['public_text_key', { public_text_key: 'custom_text' }],
    ['duration_minutes', { duration_minutes: 2 }],
    ['duration_minutes', { duration_minutes: 30.5 }],
    ['requester.id', { requester: {} }],
  ])('⭐ 400 TEZKOR_DISPATCH_INPUT_INVALID — %s', async (field, patch) => {
    expect(await errorOf(service.set({ ...base, ...patch }))).toMatchObject({
      statusCode: 400,
      code: 'TEZKOR_DISPATCH_INPUT_INVALID',
      field,
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('tugatish: noto‘g‘ri id — 400', async () => {
    expect(
      await errorOf(service.clear({ id: '0', requester: { id: '9' } })),
    ).toMatchObject({ statusCode: 400, field: 'id' });
  });
});
