import { RpcException } from '@nestjs/microservices';
import type { Repository } from 'typeorm';
import type { User } from '../entities/user.entity';
import { MarketRequisitesService } from './market-requisites.service';

/** Elchi Tezkor (BE-02 PR-B) — `identity.market.tezkor_requisites` (T-01 guard). */
describe('MarketRequisitesService', () => {
  const make = (rows: unknown[]) => {
    const query = jest.fn().mockResolvedValue(rows);
    const users = {
      metadata: { tablePath: 'identity_schema.admins' },
      query,
    } as unknown as Repository<User>;
    return { service: new MarketRequisitesService(users), query };
  };

  const errorOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(RpcException);
      return (error as RpcException).getError() as Record<string, unknown>;
    }
    throw new Error('RpcException kutilgan edi');
  };

  it('market qatori → legal_form, inn (faqat role=market, o‘chirilmagan)', async () => {
    const { service, query } = make([
      {
        id: '11',
        name: 'Shop',
        status: 'active',
        legal_form: 'yatt',
        inn: '123456789',
      },
    ]);
    await expect(service.get({ market_id: '11' })).resolves.toEqual({
      market_id: '11',
      name: 'Shop',
      status: 'active',
      legal_form: 'yatt',
      inn: '123456789',
    });
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('"identity_schema"."admins"');
    expect(sql).toContain(`"role" = 'market'`);
    expect(sql).toContain('"is_deleted" = false');
    expect(params).toEqual(['11']);
  });

  it('rekvizit bo‘sh — null qaytadi (qaror order-service’da)', async () => {
    const { service } = make([
      { id: '11', name: 'Shop', status: 'active', legal_form: null, inn: null },
    ]);
    await expect(service.get({ market_id: 11 })).resolves.toMatchObject({
      legal_form: null,
      inn: null,
    });
  });

  it('topilmadi — 404; noto‘g‘ri id — 400 (so‘rov yuborilmaydi)', async () => {
    const missing = make([]);
    expect(
      await errorOf(missing.service.get({ market_id: '5' })),
    ).toMatchObject({
      statusCode: 404,
    });
    const bad = make([]);
    expect(await errorOf(bad.service.get({ market_id: '0' }))).toMatchObject({
      statusCode: 400,
    });
    expect(bad.query).not.toHaveBeenCalled();
  });
});
