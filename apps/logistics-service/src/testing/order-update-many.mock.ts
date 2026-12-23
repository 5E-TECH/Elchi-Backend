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
/** To'plam buyruqlari: oddiy va bekor jo'natishniki (har buyurtma tekshiruvi bilan). */
export const isUpdateManyCmd = (cmd: unknown): boolean =>
  cmd === 'order.update_many' || cmd === 'order.update_many_guarded';

export function expandUpdateMany(
  send: (pattern: { cmd: string }, payload: any) => unknown,
  payload: {
    ids: string[];
    dto: unknown;
    requester?: unknown;
    /** `order.update_many_guarded`: buyurtmaga xos `canceled_send_guard`. */
    per_order?: Record<string, { canceled_send_guard?: unknown } | undefined>;
  },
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
            const guard = payload.per_order?.[id]?.canceled_send_guard;
            const reply = send(
              { cmd: 'order.update' },
              {
                id,
                dto: payload.dto,
                requester: guard
                  ? {
                      ...(payload.requester as object),
                      canceled_send_guard: guard,
                    }
                  : payload.requester,
              },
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

/**
 * Spec'ning order-service mijoziga to'plam buyruqlarini ulaydi: `order.update_many`
 * va `order.update_many_guarded` shu mijozning `order.update` javoblari orqali
 * har buyurtmaga yoyiladi (bekor jo'natish 2026-12-22 dan to'plam bilan).
 * Mijozning o'zi (va `send` mock'i) o'zgarmaydi — tekshiruvlar avvalgidek.
 */
export function routeUpdateMany<T>(client: T): T {
  const target = client as unknown as {
    send?: ((pattern: { cmd: string }, payload: any) => unknown) & {
      getMockImplementation?: () => unknown;
      mockImplementation?: (fn: unknown) => unknown;
    };
  };
  const send = target?.send;
  if (typeof send !== 'function') return client;
  const route =
    (inner: (pattern: { cmd: string }, payload: any) => unknown) =>
    (pattern: { cmd: string }, payload: any) =>
      isUpdateManyCmd(pattern?.cmd)
        ? expandUpdateMany(target.send as never, payload)
        : inner(pattern, payload);
  if (jest.isMockFunction(send)) {
    const impl = send.getMockImplementation() as
      ((pattern: { cmd: string }, payload: any) => unknown) | undefined;
    send.mockImplementation(
      route((pattern, payload) => impl?.(pattern, payload)),
    );
    return client;
  }
  target.send = route(send.bind(client)) as never;
  return client;
}
