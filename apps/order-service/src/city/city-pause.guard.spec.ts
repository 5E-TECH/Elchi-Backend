/* eslint-disable @typescript-eslint/no-unsafe-assignment -- expect.stringContaining() matcher */
import { RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { TEZKOR_DISPATCH_CMD } from '@app/common';
import {
  CITY_PAUSE_CACHE_MS,
  CITY_PAUSE_STALE_MS,
  CityPauseGuard,
} from './city-pause.guard';

/**
 * Elchi Tezkor (BE-03 PR-A) — `CityPauseGuard`: 5 s kesh, bir vaqtdagi
 * so'rovlarga bitta RPC, dispatch ishlamasa — eski ro'yxat (10 daqiqagacha)
 * yoki fail-open.
 */
const ALL = {
  id: '1',
  scope: 'all',
  district_id: null,
  public_text_key: 'technical',
  started_at: '2026-12-23T06:00:00.000Z',
  ended_at: null,
};

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  return null;
};

describe('CityPauseGuard', () => {
  let clock = Date.parse('2026-12-23T07:00:00Z');
  const make = (items: unknown[] = [ALL]) => {
    const dispatch = {
      send: jest.fn(() => of({ statusCode: 200, data: { items } })),
    };
    const guard = new CityPauseGuard(dispatch as never);
    guard.now = () => clock;
    return { guard, dispatch };
  };

  beforeEach(() => {
    clock = Date.parse('2026-12-23T07:00:00Z');
  });

  it('faol pauza — 409 SERVICE_PAUSED, umumiy matn; RPC shakli', async () => {
    const { guard, dispatch } = make();
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'standard' })),
    ).toMatchObject({
      statusCode: 409,
      code: 'SERVICE_PAUSED',
      scope: 'all',
      public_text_key: 'technical',
      message: expect.stringContaining('Texnik ishlar'),
    });
    expect(dispatch.send).toHaveBeenCalledWith(
      { cmd: TEZKOR_DISPATCH_CMD.switchActive },
      {},
    );
  });

  it('kesh 5 s: bir vaqtdagi so‘rovlar bitta RPC; muddatdan keyin qayta', async () => {
    const { guard, dispatch } = make([]);
    await Promise.all([
      guard.assertNotPaused({ service_level: 'standard' }),
      guard.assertNotPaused({ service_level: 'express' }),
      guard.assertNotPaused({ service_level: 'standard' }),
    ]);
    expect(dispatch.send).toHaveBeenCalledTimes(1);
    clock += CITY_PAUSE_CACHE_MS - 1;
    await guard.assertNotPaused({ service_level: 'standard' });
    expect(dispatch.send).toHaveBeenCalledTimes(1);
    clock += 2;
    await guard.assertNotPaused({ service_level: 'standard' });
    expect(dispatch.send).toHaveBeenCalledTimes(2);
  });

  it('⭐ dispatch ishlamasa — eski ro‘yxat (10 daqiqagacha), keyin fail-open', async () => {
    const { guard, dispatch } = make();
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'standard' })),
    ).toMatchObject({ code: 'SERVICE_PAUSED' });
    dispatch.send.mockReturnValue(throwError(() => new Error('timeout')));
    clock += CITY_PAUSE_CACHE_MS + 1;
    // Eski ro'yxat hali amalda — pauza saqlanadi.
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'standard' })),
    ).toMatchObject({ code: 'SERVICE_PAUSED' });
    clock += CITY_PAUSE_STALE_MS;
    // Eski ro'yxat ham eskirdi — yaratishga ruxsat (fail-open).
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'standard' })),
    ).toBeNull();
  });

  it('kesh yo‘q va dispatch ishlamaydi — darhol fail-open', async () => {
    const { guard, dispatch } = make();
    dispatch.send.mockReturnValue(throwError(() => new Error('down')));
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'express' })),
    ).toBeNull();
  });

  it('muddatli pauza keshda tugasa — endi to‘smaydi', async () => {
    const { guard } = make([{ ...ALL, ended_at: '2026-12-23T07:00:03.000Z' }]);
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'standard' })),
    ).toMatchObject({ code: 'SERVICE_PAUSED' });
    clock += 4_000; // hali kesh ichida, lekin ended_at o'tdi
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'standard' })),
    ).toBeNull();
  });

  it('tuman / tezkor doirasi', async () => {
    const { guard } = make([
      { ...ALL, id: '2', scope: 'express', public_text_key: 'high_demand' },
      {
        ...ALL,
        id: '3',
        scope: 'district',
        district_id: '9',
        public_text_key: 'district_unavailable',
      },
    ]);
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'standard' })),
    ).toBeNull();
    expect(
      await errorOf(guard.assertNotPaused({ service_level: 'express' })),
    ).toMatchObject({ scope: 'express' });
    expect(
      await errorOf(
        guard.assertNotPaused({
          service_level: 'standard',
          district_ids: [null, '9'],
        }),
      ),
    ).toMatchObject({ scope: 'district' });
  });
});
