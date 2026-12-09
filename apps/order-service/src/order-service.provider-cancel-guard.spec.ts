import { Order_status } from '@app/common';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { PROVIDER_RETURN_NOTIFICATION_TYPE } from './lifecycle/provider-sale-reversal';

/**
 * C5 → Q-B — SOTILGAN BUYURTMANI KARGO WEBHOOKI JIMGINA BEKOR QILMAYDI.
 *
 * `markByProvider` sotilmagan buyurtmada status-only. Sotilgan buyurtmani
 * oddiy status almashtirish bilan bekor qilish pul va holatni JIMGINA
 * ajratardi (C5). Q-B (ega 2026-12-09): kargo sotgan va pulini topshirmagan
 * posilkada sotuv avtomatik TESKARI yoziladi (haqiqiy pul zanjiri —
 * `provider-return-sale-reversal.pg.spec.ts`); buni isbotlab bo'lmasa
 * (bu yerda: sotuv qaydi yo'q) — status O'ZGARMAYDI, javob `refused`,
 * audit va superadminga bildirishnoma. Xato tashlanmaydi.
 */

function svc(status: Order_status) {
  const logs: Record<string, any>[] = [];
  const saved: Record<string, any>[] = [];
  const outbox: Array<{ pattern: string; payload: Record<string, any> }> = [];
  const runner = {
    isTransactionActive: false,
    connect: jest.fn(),
    startTransaction: jest.fn(() => {
      runner.isTransactionActive = true;
    }),
    commitTransaction: jest.fn(() => {
      runner.isTransactionActive = false;
    }),
    rollbackTransaction: jest.fn(() => {
      runner.isTransactionActive = false;
    }),
    release: jest.fn(),
    manager: {
      getRepository: () => ({
        // Qulf ostidagi buyurtma — sotuv qaydi (`sold_at`) yo'q.
        findOne: jest.fn().mockResolvedValue({ id: '1001', status }),
        // Sotuv hisob-kitob qatori yo'q.
        find: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        save: jest.fn((x: Record<string, any>) => {
          saved.push(x);
          return Promise.resolve(x);
        }),
      }),
    },
  };
  const s = Object.create(
    OrderLifecycleService.prototype,
  ) as OrderLifecycleService & Record<string, any>;

  Object.assign(s, {
    findById: jest.fn().mockResolvedValue({ id: '1001', status }),
    activityLog: {
      log: jest.fn((x: Record<string, any>) => {
        logs.push(x);
        return Promise.resolve(undefined);
      }),
    },
    outbox: {
      enqueue: jest.fn(
        (_target: string, pattern: string, payload: Record<string, any>) => {
          outbox.push({ pattern, payload });
          return Promise.resolve(undefined);
        },
      ),
    },
    logger: { warn: jest.fn() },
    dataSource: { createQueryRunner: () => runner },
    custody: { createTrackingEvent: jest.fn() },
    syncOrderToSearch: jest.fn(),
    handleDbError: (e: unknown) => {
      throw e;
    },
  });
  return { s, logs, saved, outbox, runner };
}

const cancel = (status: Order_status) => {
  const ctx = svc(status);
  return (ctx.s as any)
    .markByProvider({
      order_id: '1001',
      action: 'cancel',
      provider_slug: 'ldg',
    })
    .then((res: any) => ({ res, ...ctx }));
};

describe("C5 → Q-B — kargo 'cancel' sotilgan buyurtmada isbotsiz BEKOR QILMAYDI", () => {
  it.each([Order_status.SOLD, Order_status.PAID, Order_status.PARTLY_PAID])(
    "⭐ %s holatida (sotuv qaydi yo'q) status O'ZGARMAYDI",
    async (status) => {
      const { res, saved, runner } = await cancel(status);
      expect(res.data.refused).toBe(true);
      expect(res.data.reason).toBe('no_sale_record');
      expect(res.data.status).toBe(status);
      // Tranzaksiya qaytarildi — hech narsa saqlanmadi.
      expect(saved).toHaveLength(0);
      expect(runner.commitTransaction).not.toHaveBeenCalled();
      expect(runner.rollbackTransaction).toHaveBeenCalled();
    },
  );

  it('⭐ audit jurnaliga ANIQ sabab yoziladi', async () => {
    const { logs } = await cancel(Order_status.SOLD);
    expect(logs).toHaveLength(1);
    expect(logs[0].new_value.provider_action).toBe('cancel_refused');
    expect(logs[0].metadata.block_reason).toBe('no_sale_record');
    expect(String(logs[0].metadata.reason)).toMatch(
      /avtomatik bekor qilib bo'lmaydi/,
    );
  });

  it('⭐ superadminlarga bildirishnoma (buyurtma boshiga bitta guruh)', async () => {
    const { outbox } = await cancel(Order_status.SOLD);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].pattern).toBe('notification.dispatch');
    expect(outbox[0].payload).toEqual(
      expect.objectContaining({
        type: PROVIDER_RETURN_NOTIFICATION_TYPE,
        roles: ['superadmin'],
        group_key: 'order:1001:provider_return',
      }),
    );
    expect(outbox[0].payload.title).toBe(
      'EL-101001: kargo qaytardi — sotuv bekor qilinmadi',
    );
    expect(outbox[0].payload.data).toEqual(
      expect.objectContaining({
        order_id: '1001',
        outcome: 'blocked',
        block_reason: 'no_sale_record',
      }),
    );
  });

  it('⭐ xato TASHLANMAYDI — webhook yiqilmaydi', async () => {
    await expect(cancel(Order_status.SOLD)).resolves.toBeDefined();
  });

  it.each([Order_status.CANCELLED, Order_status.RETURNED_TO_MARKET])(
    'allaqachon bekor / sotuvchiga qaytgan (%s) — idempotent, holat orqaga qaytmaydi',
    async (status) => {
      const { res, outbox } = await cancel(status);
      expect(res.data).toMatchObject({ status, skipped: true });
      expect(res.data.refused).toBeUndefined();
      expect(outbox).toHaveLength(0);
    },
  );

  it('⭐ WAITING holatida bekor qilish AVVALGIDEK ishlaydi (status-only)', async () => {
    const ctx = svc(Order_status.WAITING);
    Object.assign(ctx.s, {
      queueExternalStatusSync: jest.fn().mockResolvedValue(undefined),
    });
    const res = await (ctx.s as any).markByProvider({
      order_id: '1001',
      action: 'cancel',
      provider_slug: 'ldg',
    });
    expect(res.data.refused).toBeUndefined();
    expect(ctx.saved).toHaveLength(1);
    expect(ctx.saved[0].status).toBe(Order_status.CANCELLED);
    expect(ctx.outbox).toHaveLength(0);
  });

  it("kargo 'sell' sotilgan buyurtmada avvalgidek idempotent", async () => {
    const ctx = svc(Order_status.SOLD);
    const res = await (ctx.s as any).markByProvider({
      order_id: '1001',
      action: 'sell',
    });
    expect(res.data.skipped).toBe(true);
  });
});
