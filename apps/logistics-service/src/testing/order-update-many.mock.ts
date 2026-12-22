import { firstValueFrom, from, isObservable, Observable, of } from 'rxjs';
import { RpcException } from '@nestjs/microservices';

/**
 * Spec yordamchisi: `order.update_many` (bekor pochta qabuli to'plami) ni
 * spec'ning o'zidagi `order.update` soxta javobi orqali har buyurtmaga
 * yoyadi — order-service `updateFullMany` kabi 8 tadan parallel, natija
 * `{ data: { results: [{ id, ok, error? }] } }`. Shunda eski spec'lardagi
 * `order.update` tekshiruvlari (yozuvlar, 409, kechikish) o'zgarmaydi.
 *
 * Faqat spec'lar import qiladi (ilova kodi emas).
 */
export function expandUpdateMany(
  send: (pattern: { cmd: string }, payload: any) => unknown,
  payload: { ids: string[]; dto: unknown; requester?: unknown },
  concurrency = 8,
): Observable<{ data: { results: unknown[] } }> {
  const run = async () => {
    const ids = payload.ids.map(String);
    const results = new Array<unknown>(ids.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
        while (next < ids.length) {
          const index = next++;
          const id = ids[index];
          try {
            const reply = send(
              { cmd: 'order.update' },
              { id, dto: payload.dto, requester: payload.requester },
            );
            await firstValueFrom(isObservable(reply) ? reply : of(reply), {
              defaultValue: undefined,
            });
            results[index] = { id, ok: true };
          } catch (error) {
            const body = (
              error instanceof RpcException ? error.getError() : error
            ) as { statusCode?: number; message?: string; reason?: string };
            const statusCode = Number(body?.statusCode);
            results[index] = {
              id,
              ok: false,
              error: {
                statusCode:
                  Number.isFinite(statusCode) && statusCode >= 400
                    ? statusCode
                    : 500,
                message: body?.message ?? String(error),
                ...(body?.reason ? { reason: body.reason } : {}),
              },
            };
          }
        }
      }),
    );
    return { data: { results } };
  };
  return from(run());
}
