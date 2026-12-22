import { firstValueFrom, of } from 'rxjs';
import { RpcException } from '@nestjs/microservices';
import { expandUpdateMany } from './order-update-many.mock';

describe('expandUpdateMany (spec yordamchisi)', () => {
  it('har buyurtmani order.update ga yoyadi, xatosini shakli bilan qaytaradi', async () => {
    const send = jest.fn((_pattern: { cmd: string }, p: { id: string }) => {
      if (p.id === '2') {
        throw new RpcException({
          statusCode: 409,
          message: 'o`zgardi',
          reason: 'canceled_post_conflict',
        });
      }
      return of({ statusCode: 200 });
    });
    const reply = await firstValueFrom(
      expandUpdateMany(send, { ids: ['1', '2'], dto: { status: 'x' } }),
    );
    expect(reply.data.results).toEqual([
      { id: '1', ok: true },
      {
        id: '2',
        ok: false,
        error: {
          statusCode: 409,
          message: 'o`zgardi',
          reason: 'canceled_post_conflict',
        },
      },
    ]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
