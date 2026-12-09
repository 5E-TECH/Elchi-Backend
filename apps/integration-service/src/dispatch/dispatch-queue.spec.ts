/* eslint-disable @typescript-eslint/unbound-method -- jest mock assertlari */
process.env.INTEGRATION_CREDENTIAL_SECRET =
  process.env.INTEGRATION_CREDENTIAL_SECRET ?? 'x'.repeat(40);

import { RpcException } from '@nestjs/microservices';
import { IntegrationServiceService } from '../integration-service.service';
import { signElchiStandardWebhook } from './dispatch-templates';

/**
 * 2-XIL YETKAZUVCHI — servis darajasi (2026-12-03): order-service
 * hodisalari → navbat (idempotent), ishchi (jo'natish / qayta urinish /
 * bekor), webhook imzosi, kompaniya haqi va ogohlantirish toshqinsizligi.
 */

const LDG = {
  id: '7',
  slug: 'fcargo-ldg',
  name: 'FCargo (LDG)',
  role: 'carrier',
  is_active: true,
  courier_user_id: '604',
  api_key: 'test_pk_1',
  dispatch_config: {
    template: 'ldg',
    tenant_domain: 'elchi',
    sender: {
      name: 'Elchi',
      phone: '+998712000000',
      region_soato: '1726',
      district_soato: '1726294',
      address: 'Chilonzor',
    },
  },
  inbound_status_mapping: {
    RECEIVED: { status: 'waiting', action: 'receive' },
    IN_TRANSIT: { status: 'waiting', action: 'receive' },
    DELIVERED: { status: 'sold', action: 'sell' },
    RETURNED: { status: 'cancelled (sent)', action: 'return_to_sender' },
    CANCELLED: { status: 'cancelled', action: 'cancel' },
  },
  dispatch_alert_at: null,
  signature_alert_at: null,
};

const ORDER = {
  id: '58501',
  status: 'on the road',
  courier_id: '604',
  total_price: 500000,
  paid_online_amount: 0,
  where_deliver: 'address',
  customer: { name: 'Ali', phone_number: '+998901112233' },
  region: { sato_code: '1703', name: 'Andijon' },
  district: { sato_code: '1703203', name: 'Asaka' },
  items: [{ product_name: 'Telefon', quantity: 1 }],
};

type Row = Record<string, any>;

function qbChain(affected = 1) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['update', 'set', 'where', 'andWhere']) {
    chain[m] = jest.fn(() => chain);
  }
  chain.execute = jest.fn().mockResolvedValue({ affected });
  return chain;
}

function svc(over: Record<string, unknown> = {}) {
  const s = Object.create(
    IntegrationServiceService.prototype,
  ) as IntegrationServiceService & Record<string, any>;
  Object.assign(
    s,
    {
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      activityLog: { log: jest.fn().mockResolvedValue(undefined) },
      integrationRepo: {
        find: jest.fn().mockResolvedValue([LDG]),
        findOne: jest.fn().mockResolvedValue(LDG),
        createQueryBuilder: jest.fn(() => qbChain(1)),
      },
      shipmentRepo: {
        findOne: jest.fn().mockResolvedValue(null),
        find: jest.fn().mockResolvedValue([]),
        create: jest.fn((d: Row) => ({ ...d })),
        save: jest.fn((d: Row) => Promise.resolve({ id: 's1', ...d })),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        count: jest.fn().mockResolvedValue(3),
      },
      decryptCredential: (v: string | null) => v,
      kickDispatchQueue: jest.fn(),
      adminNotificationGroupId: () => '-100123',
      sendAdminNotification: jest.fn().mockResolvedValue(true),
      auditActor: () => ({}),
    },
    over,
  );
  return s;
}

const rpc = (statusCode: number, http_status?: number, message = 'boom') =>
  new RpcException({
    statusCode,
    message,
    ...(http_status ? { http_status } : {}),
  });

describe("order-service hodisasi: kuryer o'zgardi", () => {
  it("bog'langan kuryerga biriktirildi — navbatga (queued, yangi Idempotency-Key)", async () => {
    const s = svc();
    const res = await s.onCarrierCourierChanged({
      order_id: '58501',
      courier_id: '604',
      previous_courier_id: null,
    });
    expect(res).toEqual({ dispatch: 'queued' });
    const saved = s.shipmentRepo.save.mock.calls[0][0];
    expect(saved).toMatchObject({
      order_id: '58501',
      integration_id: '7',
      dispatch_state: 'queued',
    });
    expect(saved.next_attempt_at).toBeInstanceOf(Date);
    expect(saved.last_request_id).toMatch(/^elchi-58501-/);
    expect(s.kickDispatchQueue).toHaveBeenCalled();
  });

  it("bog'lanmagan (oddiy) kuryer — hech narsa", async () => {
    const s = svc();
    expect(
      await s.onCarrierCourierChanged({ order_id: '58501', courier_id: '999' }),
    ).toEqual({});
    expect(s.shipmentRepo.save).not.toHaveBeenCalled();
  });

  it('IDEMPOTENT: ayni buyurtma qayta kelsa (queued / ochiq sent) — yangi posilka yo‘q', async () => {
    for (const row of [
      {
        id: 's1',
        order_id: '58501',
        integration_id: '7',
        dispatch_state: 'queued',
      },
      {
        id: 's1',
        order_id: '58501',
        integration_id: '7',
        dispatch_state: 'sent',
        external_ref: '29',
        internal_status: 'waiting',
      },
    ]) {
      const s = svc();
      s.shipmentRepo.findOne.mockResolvedValue({ isDeleted: false, ...row });
      expect(
        await s.onCarrierCourierChanged({
          order_id: '58501',
          courier_id: '604',
        }),
      ).toEqual({ dispatch: 'already' });
      expect(s.shipmentRepo.save).not.toHaveBeenCalled();
      expect(s.shipmentRepo.update).not.toHaveBeenCalled();
    }
  });

  it('yiqilgan (failed) — qayta biriktirish = qayta navbat (urinishlar 0)', async () => {
    const s = svc();
    s.shipmentRepo.findOne.mockResolvedValue({
      id: 's1',
      order_id: '58501',
      integration_id: '7',
      dispatch_state: 'failed',
      isDeleted: false,
    });
    expect(
      await s.onCarrierCourierChanged({ order_id: '58501', courier_id: '604' }),
    ).toEqual({ dispatch: 'queued' });
    expect(s.shipmentRepo.update).toHaveBeenCalledWith(
      { id: 's1' },
      expect.objectContaining({ dispatch_state: 'queued', send_attempts: 0 }),
    );
  });

  it("yakunlangan posilka (qaytgan) — YANGI raund, eski ma'lumot meta.previous'da", async () => {
    const s = svc();
    s.shipmentRepo.findOne.mockResolvedValue({
      id: 's1',
      order_id: '58501',
      integration_id: '7',
      dispatch_state: 'sent',
      external_ref: '29',
      internal_status: 'cancelled (sent)',
      last_request_id: 'elchi-58501-old',
      isDeleted: false,
    });
    await s.onCarrierCourierChanged({ order_id: '58501', courier_id: '604' });
    const patch = s.shipmentRepo.update.mock.calls[0][1];
    expect(patch).toMatchObject({
      dispatch_state: 'queued',
      external_ref: null,
      internal_status: null,
      meta: { previous: { external_ref: '29' } },
    });
    expect(patch.last_request_id).not.toBe('elchi-58501-old');
  });

  it("posilka kompaniyadan olindi (eski kuryer bog'langan) — bekor so'rovi navbatga", async () => {
    const s = svc();
    s.shipmentRepo.findOne.mockResolvedValue({
      id: 's1',
      order_id: '58501',
      integration_id: '7',
      dispatch_state: 'sent',
      external_ref: '29',
      internal_status: 'waiting',
      isDeleted: false,
    });
    const res = await s.onCarrierCourierChanged({
      order_id: '58501',
      courier_id: '111',
      previous_courier_id: '604',
    });
    expect(res).toEqual({ cancel: 'cancel_pending' });
    expect(s.shipmentRepo.update).toHaveBeenCalledWith(
      { id: 's1' },
      expect.objectContaining({
        dispatch_state: 'cancel_pending',
        meta: expect.objectContaining({ cancel_reason: 'courier_changed' }),
      }),
    );
  });

  it('hali yuborilmagan (queued) posilka olindi — kompaniyaga hech narsa, skipped', async () => {
    const s = svc();
    s.shipmentRepo.findOne.mockResolvedValue({
      id: 's1',
      order_id: '58501',
      integration_id: '7',
      dispatch_state: 'queued',
      isDeleted: false,
    });
    expect(
      await s.onCarrierCourierChanged({
        order_id: '58501',
        courier_id: null,
        previous_courier_id: '604',
      }),
    ).toEqual({ cancel: 'skipped' });
    expect(s.shipmentRepo.update.mock.calls[0][1]).toMatchObject({
      dispatch_state: 'skipped',
      next_attempt_at: null,
    });
  });

  it("avtomatik jo'natish o'chiq — disabled", async () => {
    const s = svc();
    s.integrationRepo.find.mockResolvedValue([
      {
        ...LDG,
        dispatch_config: { ...LDG.dispatch_config, auto_dispatch: false },
      },
    ]);
    expect(
      await s.onCarrierCourierChanged({ order_id: '58501', courier_id: '604' }),
    ).toEqual({ dispatch: 'disabled' });
  });
});

describe('order-service hodisasi: buyurtma bekor qilindi', () => {
  const sent = {
    id: 's1',
    order_id: '58501',
    integration_id: '7',
    dispatch_state: 'sent',
    external_ref: '29',
    internal_status: 'waiting',
    isDeleted: false,
  };

  it("posilka kompaniyada ochiq — bekor so'rovi", async () => {
    const s = svc();
    s.shipmentRepo.findOne.mockResolvedValue(sent);
    expect(
      await s.onCarrierOrderStatusChanged({
        order_id: '58501',
        from_status: 'waiting',
        to_status: 'cancelled',
      }),
    ).toEqual({ cancel: 'cancel_pending' });
  });

  it('AKS SADO YO‘Q: bekorni kompaniya o‘zi aytgan (ichki holat yakuniy) — yuborilmaydi', async () => {
    const s = svc();
    s.shipmentRepo.findOne.mockResolvedValue({
      ...sent,
      internal_status: 'cancelled',
    });
    expect(
      await s.onCarrierOrderStatusChanged({
        order_id: '58501',
        to_status: 'cancelled',
      }),
    ).toEqual({ cancel: 'terminal' });
    expect(s.shipmentRepo.update).not.toHaveBeenCalled();
  });

  it("bekor bo'lmagan holat / bog'lanmagan ulanish — e'tiborsiz", async () => {
    const s = svc();
    expect(
      await s.onCarrierOrderStatusChanged({ order_id: '1', to_status: 'sold' }),
    ).toEqual({ skipped: 'not_a_cancel' });
    s.shipmentRepo.findOne.mockResolvedValue(sent);
    s.integrationRepo.findOne.mockResolvedValue({
      ...LDG,
      courier_user_id: null,
    });
    expect(
      await s.onCarrierOrderStatusChanged({
        order_id: '58501',
        to_status: 'cancelled',
      }),
    ).toEqual({ skipped: 'not_linked' });
  });
});

describe('Navbat ishchisi — jo‘natish', () => {
  const queued = {
    id: 's1',
    order_id: '58501',
    integration_id: '7',
    dispatch_state: 'queued',
    last_request_id: 'elchi-58501-k1',
    send_attempts: 0,
    next_attempt_at: new Date(0),
  };

  function worker(over: Record<string, unknown> = {}) {
    const s = svc({
      rmqRequest: jest.fn().mockResolvedValue({ data: ORDER }),
      dispatchShipment: jest.fn().mockResolvedValue({ statusCode: 201 }),
      ...over,
    });
    s.shipmentRepo.find.mockResolvedValue([queued]);
    return s;
  }

  it('muvaffaqiyat: oldindan o‘qilgan buyurtma va AYNI kalit bilan, keyin sent', async () => {
    const s = worker();
    const res = await s.processDispatchQueue(10);
    expect(res).toMatchObject({ claimed: 1, sent: 1 });
    expect(s.dispatchShipment).toHaveBeenCalledWith({
      integration_id: '7',
      order_id: '58501',
      context: { idempotency_key: 'elchi-58501-k1' },
      prefetched_order: ORDER,
    });
    expect(s.shipmentRepo.update).toHaveBeenLastCalledWith(
      { id: 's1' },
      { dispatch_state: 'sent', next_attempt_at: null },
    );
  });

  it('boshqa replika band qilgan (affected 0) — yubormaydi', async () => {
    const s = worker();
    s.shipmentRepo.update.mockResolvedValueOnce({ affected: 0 });
    const res = await s.processDispatchQueue(10);
    expect(res.claimed).toBe(0);
    expect(s.dispatchShipment).not.toHaveBeenCalled();
  });

  it('buyurtma shu orada boshqa kuryerga o‘tgan — skipped, yuborilmaydi', async () => {
    const s = worker({
      rmqRequest: jest
        .fn()
        .mockResolvedValue({ data: { ...ORDER, courier_id: '111' } }),
    });
    const res = await s.processDispatchQueue(10);
    expect(res.skipped).toBe(1);
    expect(s.dispatchShipment).not.toHaveBeenCalled();
  });

  it('vaqtinchalik xato (503) — qayta navbat, 2 daqiqa × urinish', async () => {
    const s = worker({
      dispatchShipment: jest.fn().mockRejectedValue(rpc(502, 503)),
    });
    s.shipmentRepo.findOne.mockResolvedValue({ ...queued, send_attempts: 2 });
    const before = Date.now();
    const res = await s.processDispatchQueue(10);
    expect(res.retry).toBe(1);
    const patch = s.shipmentRepo.update.mock.calls.at(-1)[1];
    expect(patch.dispatch_state).toBe('queued');
    expect(patch.send_attempts).toBe(2);
    expect(patch.next_attempt_at.getTime() - before).toBeGreaterThanOrEqual(
      4 * 60_000 - 1000,
    );
    expect(s.sendAdminNotification).not.toHaveBeenCalled();
  });

  it('429 urinishga sanalmaydi, 60 s dan keyin', async () => {
    const s = worker({
      dispatchShipment: jest.fn().mockRejectedValue(rpc(429, 429)),
    });
    s.shipmentRepo.findOne.mockResolvedValue({ ...queued, send_attempts: 3 });
    await s.processDispatchQueue(10);
    const patch = s.shipmentRepo.update.mock.calls.at(-1)[1];
    expect(patch.send_attempts).toBe(2);
    expect(patch.dispatch_state).toBe('queued');
  });

  it("doimiy xato (400: sozlama/ma'lumot) — failed + admin Telegram", async () => {
    const s = worker({
      dispatchShipment: jest
        .fn()
        .mockRejectedValue(rpc(400, undefined, "SOATO yo'q")),
    });
    s.shipmentRepo.findOne.mockResolvedValue({ ...queued, send_attempts: 1 });
    const res = await s.processDispatchQueue(10);
    expect(res.failed).toBe(1);
    expect(s.shipmentRepo.update).toHaveBeenCalledWith(
      { id: 's1' },
      expect.objectContaining({
        dispatch_state: 'failed',
        next_attempt_at: null,
        last_error: "SOATO yo'q",
      }),
    );
    expect(s.sendAdminNotification).toHaveBeenCalledWith(
      expect.stringContaining('YUBORILMADI'),
    );
  });

  it('urinishlar tugadi (8) — failed', async () => {
    const s = worker({
      dispatchShipment: jest.fn().mockRejectedValue(rpc(502, 502)),
    });
    s.shipmentRepo.findOne.mockResolvedValue({ ...queued, send_attempts: 8 });
    const res = await s.processDispatchQueue(10);
    expect(res.failed).toBe(1);
  });
});

describe('Navbat ishchisi — bekor so‘rovi', () => {
  const pending = {
    id: 's1',
    order_id: '58501',
    integration_id: '7',
    dispatch_state: 'cancel_pending',
    external_ref: '29',
    cancel_attempts: 0,
    meta: { cancel_reason: 'order_cancelled' },
  };

  it('LDG: POST /orders/29/cancel (kalit sarlavhada) → cancelled', async () => {
    const s = svc({
      executeExternalRequest: jest
        .fn()
        .mockResolvedValue({ data: { raw: {} } }),
    });
    s.shipmentRepo.find.mockResolvedValue([pending]);
    const res = await s.processDispatchQueue(10);
    expect(res.cancelled).toBe(1);
    expect(s.executeExternalRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: 'fcargo-ldg',
        endpoint: '/orders/29/cancel',
        method: 'POST',
        use_auth: false,
        headers: expect.objectContaining({ 'X-API-Key': 'test_pk_1' }),
      }),
    );
  });

  it("bekor yo'li yo'q (custom, cancel sozlanmagan) — cancel_failed + ogohlantirish", async () => {
    const s = svc({ executeExternalRequest: jest.fn() });
    s.integrationRepo.findOne.mockResolvedValue({
      ...LDG,
      dispatch_config: { endpoint: '/orders' },
    });
    s.shipmentRepo.find.mockResolvedValue([pending]);
    const res = await s.processDispatchQueue(10);
    expect(res.cancel_failed).toBe(1);
    expect(s.executeExternalRequest).not.toHaveBeenCalled();
    expect(s.sendAdminNotification).toHaveBeenCalled();
  });

  it('bekor tugagach posilka boshqa 2-xil kompaniyaga navbatga (meta.next_dispatch)', async () => {
    const other = { ...LDG, id: '8', slug: 'other' };
    const s = svc({
      executeExternalRequest: jest
        .fn()
        .mockResolvedValue({ data: { raw: {} } }),
    });
    s.integrationRepo.findOne.mockImplementation(({ where }: Row) =>
      Promise.resolve(where.id === '8' ? other : LDG),
    );
    const row = {
      ...pending,
      meta: { next_dispatch: { integration_id: '8' } },
    };
    s.shipmentRepo.find.mockResolvedValue([row]);
    s.shipmentRepo.findOne.mockResolvedValue(row);
    await s.processDispatchQueue(10);
    expect(s.shipmentRepo.update).toHaveBeenLastCalledWith(
      { id: 's1' },
      expect.objectContaining({
        integration_id: '8',
        dispatch_state: 'queued',
      }),
    );
  });
});

describe('Shablonli jo‘natish (dispatchShipment → LDG)', () => {
  function dispatcher(raw: unknown, over: Record<string, unknown> = {}) {
    return svc({
      rmqRequest: jest.fn().mockResolvedValue({ data: ORDER }),
      executeExternalRequest: jest.fn().mockResolvedValue({ data: { raw } }),
      upsertShipment: jest.fn().mockResolvedValue({}),
      ...over,
    });
  }

  it('javobdan raqam va kuzatuv kodi yoziladi, holat sent', async () => {
    const s = dispatcher({
      success: true,
      data: {
        order_id: 29,
        tracking_number: 'PKG1',
        status: { code: 'created' },
      },
    });
    const res: any = await s.dispatchShipment({
      integration_id: '7',
      order_id: '58501',
    });
    expect(res.data).toMatchObject({
      external_ref: '29',
      tracking_number: 'PKG1',
    });
    expect(s.executeExternalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: '/orders', use_auth: false }),
    );
    expect(s.upsertShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        external_ref: '29',
        tracking_number: 'PKG1',
        provider_status: 'created',
        dispatch_state: 'sent',
        last_error: null,
      }),
    );
  });

  it('«allaqachon bor» — xato emas, webhook bog‘laydi', async () => {
    const s = dispatcher(null, {
      executeExternalRequest: jest
        .fn()
        .mockRejectedValue(rpc(422, 422, 'external_order_id already exists')),
    });
    const res: any = await s.dispatchShipment({
      integration_id: '7',
      order_id: '58501',
    });
    expect(res.data.already_exists).toBe(true);
    expect(s.upsertShipment).toHaveBeenCalledWith(
      expect.objectContaining({ dispatch_state: 'sent' }),
    );
  });

  it("SOATO yo'q — 400, kompaniyaga so'rov ketmaydi, last_error yoziladi", async () => {
    const s = dispatcher(null, {
      rmqRequest: jest.fn().mockResolvedValue({
        data: { ...ORDER, district: { sato_code: null } },
      }),
    });
    await expect(
      s.dispatchShipment({ integration_id: '7', order_id: '58501' }),
    ).rejects.toBeInstanceOf(RpcException);
    expect(s.executeExternalRequest).not.toHaveBeenCalled();
    expect(s.upsertShipment).toHaveBeenCalledWith(
      expect.objectContaining({ last_error: expect.stringMatching(/SOATO/) }),
    );
  });
});

describe('Kompaniya statusi → buyurtma (amallar va haq)', () => {
  const shipment = {
    id: 's1',
    order_id: '58501',
    integration_id: '7',
    external_ref: '29',
    internal_status: 'waiting',
    dispatch_state: 'sent',
  };

  function applier(over: Record<string, unknown> = {}) {
    return svc({
      upsertShipment: jest.fn().mockResolvedValue({}),
      actAsLinkedCourier: jest.fn().mockResolvedValue('ok'),
      recordProviderReceivable: jest.fn().mockResolvedValue({}),
      cancelProviderReceivable: jest.fn().mockResolvedValue(undefined),
      // Q-B: kargo qarzi hali SETTLED emas.
      receivableRepo: { findOne: jest.fn().mockResolvedValue(null) },
      rmqRequest: jest.fn(
        (_client: unknown, { cmd }: { cmd: string }, payload: Row) => {
          if (cmd === 'order.provider.mark') {
            return Promise.resolve({
              data:
                payload?.action === 'sell'
                  ? {
                      status: 'sold',
                      cod_collected: 450000,
                      where_deliver: 'center',
                    }
                  : { status: 'cancelled' },
            });
          }
          if (cmd === 'identity.courier.find_by_ids') {
            return Promise.resolve({
              data: [{ id: '604', tariff_home: 28000, tariff_center: 22000 }],
            });
          }
          return Promise.resolve(null);
        },
      ),
      ...over,
    });
  }
  const call = (s: any, status: string, row: Row = shipment) =>
    s.applyProviderStatusToShipment(LDG, row, status, null);
  const cmds = (s: any) => s.rmqRequest.mock.calls.map((c: any[]) => c[1].cmd);

  it('DELIVERED — sotuv, qarz COD 450 000, haq 22 000 (markazga tarifi)', async () => {
    const s = applier();
    const res = await call(s, 'DELIVERED');
    expect(res.outcome).toBe('updated');
    expect(s.rmqRequest.mock.calls[0][2]).toMatchObject({ action: 'sell' });
    expect(s.recordProviderReceivable).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 450000,
        fee: 22000,
        fee_source: 'courier_tariff',
      }),
    );
  });

  it('RECEIVED — kuryer nomidan skan-qabul (waiting), pul yo‘q', async () => {
    const s = applier();
    await call(s, 'RECEIVED', { ...shipment, internal_status: null });
    expect(s.actAsLinkedCourier).toHaveBeenCalledWith(LDG, 'receive', '58501');
    expect(cmds(s)).not.toContain('order.provider.mark');
  });

  it('RETURNED — buyurtma bekor + qaytarish pochtasi (cancelled (sent))', async () => {
    const s = applier();
    await call(s, 'RETURNED');
    expect(s.rmqRequest.mock.calls[0][2]).toMatchObject({ action: 'cancel' });
    expect(s.cancelProviderReceivable).toHaveBeenCalled();
    expect(s.actAsLinkedCourier).toHaveBeenCalledWith(
      LDG,
      'return_post',
      '58501',
    );
  });

  it('ORQAGA QAYTMAYDI: sotilgandan keyin kelgan IN_TRANSIT — faqat kompaniya statusi', async () => {
    const s = applier();
    const res = await call(s, 'IN_TRANSIT', {
      ...shipment,
      internal_status: 'sold',
    });
    expect(res.outcome).toBe('unchanged');
    expect(s.actAsLinkedCourier).not.toHaveBeenCalled();
    expect(s.upsertShipment).toHaveBeenCalledWith(
      expect.not.objectContaining({ internal_status: expect.anything() }),
    );
  });

  it("navbatdagi bekor so'rovi yakuniy statusdan keyin ortiqcha — bekor qilinadi", async () => {
    const s = applier();
    await call(s, 'DELIVERED', {
      ...shipment,
      dispatch_state: 'cancel_pending',
    });
    expect(s.shipmentRepo.update).toHaveBeenCalledWith(
      { id: 's1' },
      { dispatch_state: 'sent', next_attempt_at: null },
    );
  });
});

/**
 * Q-A (ega, 2026-12-09: «Elchi orqali Rizo'ga»). Kompaniyaga jo'natuvchi
 * sifatida Elchi manzili beriladi — «qaytdi» posilka Elchi'ga keladi. CLOSED
 * dan hamkorga qaytarish yo'li yo'q, shuning uchun hamkor posilkasida
 * `return` amali `return_to_sender` (bekor + qaytarish pochtasi) ga
 * almashtiriladi. Hamkor bo'lmagan buyurtmada xarita o'zgarmaydi.
 */
describe('Q-A — hamkor posilkasida kompaniya «qaytdi» (return) → Elchi orqali qaytish', () => {
  const CUSTOM = {
    ...LDG,
    inbound_status_mapping: {
      ...LDG.inbound_status_mapping,
      RETURNED_CLOSED: { status: 'closed', action: 'return' },
    },
  };
  const shipment = {
    id: 's1',
    order_id: '58501',
    integration_id: '7',
    external_ref: '29',
    internal_status: 'waiting',
    dispatch_state: 'sent',
  };

  function applier(partnerRef: unknown) {
    const findOne =
      partnerRef instanceof Error
        ? jest.fn().mockRejectedValue(partnerRef)
        : jest.fn().mockResolvedValue(partnerRef);
    return svc({
      partnerShipmentRefRepo: { findOne },
      upsertShipment: jest.fn().mockResolvedValue({}),
      actAsLinkedCourier: jest.fn().mockResolvedValue('ok'),
      recordProviderReceivable: jest.fn().mockResolvedValue({}),
      cancelProviderReceivable: jest.fn().mockResolvedValue(undefined),
      receivableRepo: { findOne: jest.fn().mockResolvedValue(null) },
      rmqRequest: jest
        .fn()
        .mockResolvedValue({ data: { status: 'cancelled' } }),
    });
  }
  const call = (s: any) =>
    s.applyProviderStatusToShipment(CUSTOM, shipment, 'RETURNED_CLOSED', null);
  const markActions = (s: any) =>
    s.rmqRequest.mock.calls
      .filter((c: any[]) => c[1].cmd === 'order.provider.mark')
      .map((c: any[]) => c[2].action);

  it('⭐ hamkor posilkasi: bekor + qaytarish pochtasi, CLOSED EMAS', async () => {
    const s = applier({ id: 'r1', order_id: '58501', partner_id: '3' });
    const res = await call(s);
    expect(s.partnerShipmentRefRepo.findOne).toHaveBeenCalledWith({
      where: { order_id: '58501', isDeleted: false },
    });
    expect(markActions(s)).toEqual(['cancel']);
    expect(s.cancelProviderReceivable).toHaveBeenCalled();
    expect(s.actAsLinkedCourier).toHaveBeenCalledWith(
      CUSTOM,
      'return_post',
      '58501',
    );
    expect(s.upsertShipment).toHaveBeenCalledWith(
      expect.objectContaining({ internal_status: 'cancelled (sent)' }),
    );
    expect(res).toMatchObject({
      outcome: 'updated',
      internal_status: 'cancelled (sent)',
      action: 'return_to_sender',
    });
    // Audit: almashtirish izi qoladi.
    expect(s.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          action: 'return_to_sender',
          mapped_action: 'return',
        }),
      }),
    );
  });

  it('hamkor bo‘lmagan buyurtma: xarita o‘zgarmaydi (return → CLOSED)', async () => {
    const s = applier(null);
    const res = await call(s);
    expect(markActions(s)).toEqual(['return']);
    expect(s.actAsLinkedCourier).not.toHaveBeenCalled();
    expect(res).toMatchObject({ internal_status: 'closed', action: 'return' });
  });

  it('hamkor yozuvi o‘qilmasa — xato yuqoriga, hech narsa yozilmaydi (jimgina CLOSED yo‘q)', async () => {
    const s = applier(new Error('db down'));
    await expect(call(s)).rejects.toThrow('db down');
    expect(s.upsertShipment).not.toHaveBeenCalled();
    expect(s.rmqRequest).not.toHaveBeenCalled();
  });

  it('boshqa amallar uchun hamkor yozuvi so‘ralmaydi', async () => {
    const s = applier({ id: 'r1' });
    await s.applyProviderStatusToShipment(CUSTOM, shipment, 'DELIVERED', null);
    expect(s.partnerShipmentRefRepo.findOne).not.toHaveBeenCalled();
    expect(markActions(s)).toEqual(['sell']);
  });
});

/**
 * Q-B (ega 2026-12-09, «hamma kargoga»): kargo SOTILGAN posilkani «qaytdi»
 * desa — order-service sotuvni teskari yozadi yoki to'xtatadi. Kargo qarzi
 * FAQAT sotuv haqiqatan bekor bo'lganda yopiladi (ilgari shartsiz yopilardi:
 * buyurtma `sold` qolib, kargodan pul kutilmasdi).
 */
describe('Q-B — sotilgan posilkaga «qaytdi»: kargo qarzi va qaytarish pochtasi', () => {
  const shipment = {
    id: 's1',
    order_id: '58501',
    integration_id: '7',
    external_ref: '29',
    internal_status: 'sold',
    dispatch_state: 'sent',
  };

  function applier(
    reply: Row | null,
    opts: { settled?: boolean; returnPost?: string } = {},
  ) {
    return svc({
      upsertShipment: jest.fn().mockResolvedValue({}),
      actAsLinkedCourier: jest.fn().mockResolvedValue(opts.returnPost ?? 'ok'),
      recordProviderReceivable: jest.fn().mockResolvedValue({}),
      cancelProviderReceivable: jest.fn().mockResolvedValue(undefined),
      receivableRepo: {
        findOne: jest
          .fn()
          .mockResolvedValue(
            opts.settled ? { id: 'rcv1', status: 'settled' } : null,
          ),
      },
      rmqRequest: jest.fn((_client: unknown, { cmd }: { cmd: string }) =>
        Promise.resolve(cmd === 'order.provider.mark' ? reply : null),
      ),
    });
  }
  const call = (s: any) =>
    s.applyProviderStatusToShipment(LDG, shipment, 'RETURNED', null);
  const markPayload = (s: any) =>
    s.rmqRequest.mock.calls.find(
      (c: any[]) => c[1].cmd === 'order.provider.mark',
    )?.[2];

  it('⭐ sotuv teskari yozildi — qarz yopiladi, qaytarish pochtasi ochiladi', async () => {
    const s = applier({
      data: { status: 'cancelled', sale_reversed: true },
    });
    const res = await call(s);
    expect(markPayload(s)).toMatchObject({ action: 'cancel' });
    expect(markPayload(s).receivable_settled).toBeUndefined();
    expect(s.cancelProviderReceivable).toHaveBeenCalledWith('7', '58501');
    expect(s.actAsLinkedCourier).toHaveBeenCalledWith(
      LDG,
      'return_post',
      '58501',
    );
    expect(res.return_post).toBe('ok');
  });

  it('⭐ sotuv bekor qilinmadi (to‘xtatildi) — qarz OCHIQ, qaytarish pochtasi YO‘Q', async () => {
    const s = applier({
      data: {
        status: 'sold',
        refused: true,
        reason: 'provider_remitted',
        skipped: true,
      },
    });
    const res = await call(s);
    expect(s.cancelProviderReceivable).not.toHaveBeenCalled();
    expect(s.actAsLinkedCourier).not.toHaveBeenCalled();
    expect(res.return_post).toBe('not_opened_sale_kept');
    expect(s.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('provider receivable KEPT'),
    );
  });

  it('⭐ kargo qarzi SETTLED — order-service ga `receivable_settled: true`', async () => {
    const s = applier(
      { data: { status: 'sold', refused: true, reason: 'provider_remitted' } },
      { settled: true },
    );
    await call(s);
    expect(s.receivableRepo.findOne).toHaveBeenCalledWith({
      where: {
        integration_id: '7',
        order_id: '58501',
        status: 'settled',
        isDeleted: false,
      },
    });
    expect(markPayload(s)).toMatchObject({
      action: 'cancel',
      receivable_settled: true,
    });
    expect(s.cancelProviderReceivable).not.toHaveBeenCalled();
  });

  it('qarz jadvali o‘qilmasa — «topshirgan» deb olinadi (avtomatik bekor yo‘q)', async () => {
    const s = applier({ data: { status: 'sold', refused: true } });
    s.receivableRepo.findOne.mockRejectedValue(new Error('db down'));
    await call(s);
    expect(markPayload(s).receivable_settled).toBe(true);
  });

  it('⭐ ko‘rib chiqish (1): javob ikki urinishda ham o‘qilmasa — qarz ochiq, posilka holati ESKISIGA qaytadi, pochta ochilmaydi, admin xabari', async () => {
    const s = applier(null);
    const res = await call(s);
    const markCalls = s.rmqRequest.mock.calls.filter(
      (c: any[]) => c[1].cmd === 'order.provider.mark',
    );
    expect(markCalls).toHaveLength(2);
    expect(markCalls[0]).toHaveLength(3); // birinchisi — odatiy 5 s
    expect(markCalls[1][3]).toBe(10000);
    expect(s.cancelProviderReceivable).not.toHaveBeenCalled();
    // Keyingi webhook / solishtiruv amalni to'liq qayta yuritsin.
    expect(s.upsertShipment).toHaveBeenLastCalledWith({
      order_id: '58501',
      integration_id: '7',
      internal_status: 'sold',
    });
    expect(s.actAsLinkedCourier).not.toHaveBeenCalled();
    expect(res.return_post).toBe('deferred_order_unknown');
    expect(s.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        entity_type: 'ProviderShipment',
        new_value: { internal_status: 'sold', order_reply: 'unknown' },
      }),
    );
    expect(s.sendAdminNotification).toHaveBeenCalledWith(
      expect.stringContaining('buyurtma javob bermadi'),
    );
    expect(s.sendAdminNotification).toHaveBeenCalledWith(
      expect.stringContaining(
        'Kargo qarzi yopilmadi, qaytarish pochtasi ochilmadi.',
      ),
    );
  });

  it('javob o‘qilmadi, lekin kargo qarzi allaqachon SETTLED — xabar «yopilgan» deydi, «ochiq» demaydi (staging 2026-12-10)', async () => {
    const s = applier(null, { settled: true });
    await call(s);
    expect(s.cancelProviderReceivable).not.toHaveBeenCalled();
    const calls = s.sendAdminNotification.mock.calls;
    const text = String(calls[calls.length - 1]?.[0]);
    expect(text).toContain('buyurtma javob bermadi');
    expect(text).toContain(
      "Kargo qarzi allaqachon yopilgan (pul Elchi'da), qaytarish pochtasi ochilmadi.",
    );
    expect(text).not.toContain('ochiq');
  });

  it('to‘xtatilgan amal logi qarz SETTLED bo‘lsa «ochiq» demaydi', async () => {
    const s = applier(
      { data: { status: 'sold', refused: true, reason: 'provider_remitted' } },
      { settled: true },
    );
    await call(s);
    expect(s.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "provider receivable KEPT for order 58501: sotuv bekor qilinmadi (provider_remitted) — kargo qarzi allaqachon yopilgan (pul Elchi'da), tegilmadi.",
      ),
    );
  });

  it('⭐ ko‘rib chiqish (1): birinchi javob kechiksa qayta so‘raladi — qarz yopiladi, holat tiklanmaydi', async () => {
    const s = applier(null);
    let calls = 0;
    s.rmqRequest.mockImplementation(
      (_client: unknown, { cmd }: { cmd: string }) => {
        if (cmd !== 'order.provider.mark') return Promise.resolve(null);
        calls += 1;
        return Promise.resolve(
          calls === 1 ? null : { data: { status: 'cancelled', skipped: true } },
        );
      },
    );
    const res = await call(s);
    expect(calls).toBe(2);
    expect(s.cancelProviderReceivable).toHaveBeenCalledWith('7', '58501');
    expect(s.upsertShipment).not.toHaveBeenCalledWith(
      expect.objectContaining({ internal_status: 'sold' }),
    );
    expect(res.return_post).toBe('ok');
    expect(s.sendAdminNotification).not.toHaveBeenCalled();
  });

  it('ko‘rib chiqish: qayta urinishgacha posilka sotuvchiga yetgan (`returned_to_market`) — tasdiq, qarz yopiladi', async () => {
    const s = applier({
      data: { status: 'returned_to_market', skipped: true },
    });
    await call(s);
    expect(s.cancelProviderReceivable).toHaveBeenCalledWith('7', '58501');
  });

  it('ko‘rib chiqish (3): bekor qilingan buyurtmaga «yetkazildi» rad etilsa — kargo qarzi YOZILMAYDI (qayta ochilmaydi)', async () => {
    const s = applier({
      data: {
        status: 'cancelled',
        skipped: true,
        refused: true,
        reason: 'order_cancelled',
      },
    });
    await s.applyProviderStatusToShipment(
      LDG,
      { ...shipment, internal_status: 'cancelled' },
      'DELIVERED',
      null,
    );
    expect(markPayload(s)).toMatchObject({ action: 'sell' });
    expect(s.recordProviderReceivable).not.toHaveBeenCalled();
    expect(s.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        new_value: { receivable: 'skipped', reason: 'sell_refused' },
      }),
    );
    // Sotuvda qayta urinish yo'q (javob bor).
    expect(
      s.rmqRequest.mock.calls.filter(
        (c: any[]) => c[1].cmd === 'order.provider.mark',
      ),
    ).toHaveLength(1);
  });

  it('sotuvda (sell) qarz jadvali so‘ralmaydi', async () => {
    const s = applier({ data: { status: 'sold', cod_collected: 1000 } });
    await s.applyProviderStatusToShipment(
      LDG,
      { ...shipment, internal_status: 'waiting' },
      'DELIVERED',
      null,
    );
    expect(s.receivableRepo.findOne).not.toHaveBeenCalled();
    expect(markPayload(s).receivable_settled).toBeUndefined();
  });

  it.each(['skipped', 'failed'])(
    '#903 izohi: qaytarish pochtasi ochilmasa (%s) — jurnal + admin xabari',
    async (result) => {
      const s = applier(
        { data: { status: 'cancelled' } },
        { returnPost: result },
      );
      const res = await call(s);
      expect(res.return_post).toBe(result);
      expect(s.activityLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          entity_type: 'ProviderShipment',
          entity_id: '58501',
          new_value: { return_post: result },
        }),
      );
      expect(s.sendAdminNotification).toHaveBeenCalledWith(
        expect.stringContaining('qaytarish pochtasi ochilmadi'),
      );
    },
  );
});

describe('Q-B ko‘rib chiqish (4): kargo qarzini bekor qilish — shartli UPDATE', () => {
  function receivables(opts: {
    pending?: boolean;
    affected?: number;
    settled?: boolean;
  }) {
    const findOne = jest.fn(({ where }: { where: Row }) => {
      if (where.status === 'pending') {
        return Promise.resolve(
          opts.pending ? { id: 'rcv1', status: 'pending' } : null,
        );
      }
      return Promise.resolve(
        opts.settled ? { id: 'rcv1', status: 'settled' } : null,
      );
    });
    return svc({
      receivableRepo: {
        findOne,
        update: jest.fn().mockResolvedValue({ affected: opts.affected ?? 1 }),
        save: jest.fn(),
      },
    });
  }

  it('PENDING — faqat PENDING sharti bilan CANCELLED, jurnal yoziladi', async () => {
    const s = receivables({ pending: true });
    await s.cancelProviderReceivable('7', '58501');
    expect(s.receivableRepo.update).toHaveBeenCalledWith(
      { id: 'rcv1', status: 'pending' },
      { status: 'cancelled' },
    );
    expect(s.receivableRepo.save).not.toHaveBeenCalled();
    expect(s.activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        entity_type: 'ProviderReceivable',
        new_value: { status: 'cancelled' },
      }),
    );
    expect(s.sendAdminNotification).not.toHaveBeenCalled();
  });

  it('⭐ remittance bilan poyga: shu orada SETTLED — bekor qilinmaydi, admin xabari', async () => {
    const s = receivables({ pending: true, affected: 0, settled: true });
    await s.cancelProviderReceivable('7', '58501');
    expect(s.activityLog.log).not.toHaveBeenCalled();
    expect(s.sendAdminNotification).toHaveBeenCalledWith(
      expect.stringContaining('kargo pulni topshirgan'),
    );
  });

  it('qarz yo‘q (prepaid / allaqachon bekor) — jim', async () => {
    const s = receivables({});
    await s.cancelProviderReceivable('7', '58501');
    expect(s.receivableRepo.update).not.toHaveBeenCalled();
    expect(s.sendAdminNotification).not.toHaveBeenCalled();
  });
});

describe('Kompaniya haqi — qarz va balans', () => {
  it("kuryer bog'lanmagan — haq 0 (eski ma'no), tarif o'qilmadi — unavailable", async () => {
    const s = svc({ rmqRequest: jest.fn().mockResolvedValue(null) });
    expect(
      await s.resolveCarrierFee(
        { ...LDG, courier_user_id: null },
        '1',
        'address',
      ),
    ).toEqual({ fee: 0, source: null });
    expect(await s.resolveCarrierFee(LDG, '1', 'address')).toEqual({
      fee: 0,
      source: 'unavailable',
    });
  });

  it('haq COD dan oshmaydi (qarzda COD gacha kesiladi)', async () => {
    const s = svc({
      receivableRepo: {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((d: Row) => d),
        save: jest.fn((d: Row) => Promise.resolve({ id: 'r1', ...d })),
      },
    });
    const saved = await s.recordProviderReceivable({
      integration_id: '7',
      order_id: '1',
      amount: 10000,
      fee: 28000,
      fee_source: 'courier_tariff',
    });
    expect(saved).toMatchObject({ amount: '10000.00', fee: '10000.00' });
  });

  it("balans: yig'ilgan − haq = ular bizga qarzdor; to'lanadigan = netto − avans", async () => {
    const qb: Row = {};
    for (const m of ['select', 'addSelect', 'where', 'andWhere']) {
      qb[m] = jest.fn(() => qb);
    }
    qb.getRawOne = jest
      .fn()
      .mockResolvedValue({ sum: '48600000', fee: '3052000', count: '212' });
    const s = svc({
      receivableRepo: { createQueryBuilder: jest.fn(() => qb) },
      remittanceRepo: {},
      computeRemittanceAdvance: jest.fn().mockResolvedValue(100_000_00),
    });
    const res: any = await s.getProviderBalance('7');
    expect(res.data).toMatchObject({
      outstanding_amount: 48_600_000,
      fee_amount: 3_052_000,
      net_outstanding_amount: 45_548_000,
      advance_balance: 100_000,
      payable_amount: 45_448_000,
    });
  });
});

describe('Admin ogohlantirishlari — toshqinsiz', () => {
  it('oynada allaqachon yuborilgan (band qilib bo‘lmadi) — xabar YO‘Q', async () => {
    const s = svc();
    s.integrationRepo.createQueryBuilder.mockReturnValue(qbChain(0));
    expect(
      await s.alertCarrierFailure(LDG, {
        kind: 'dispatch',
        order_id: '1',
        attempts: 8,
        message: 'x',
      }),
    ).toBe(false);
    expect(s.sendAdminNotification).not.toHaveBeenCalled();
  });

  it('yuborilmadi — band bo‘shatiladi (keyingi xatoda qayta)', async () => {
    const s = svc({
      sendAdminNotification: jest.fn().mockResolvedValue(false),
    });
    const release = qbChain(1);
    s.integrationRepo.createQueryBuilder
      .mockReturnValueOnce(qbChain(1))
      .mockReturnValueOnce(release);
    await s.alertRejectedSignature(LDG, 'no_match');
    expect(release.set).toHaveBeenCalledWith(
      expect.objectContaining({ signature_alert_at: null }),
    );
  });

  it('band qilish SQL: oyna (soniya) va updatedAt tegilmaydi', async () => {
    const s = svc();
    const chain = qbChain(1);
    s.integrationRepo.createQueryBuilder.mockReturnValue(chain);
    await s.alertRejectedSignature(LDG, 'no_match');
    expect(chain.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('signature_alert_at IS NULL'),
      { secs: 3600 },
    );
    expect(chain.set.mock.calls[0][0].updatedAt()).toBe('"updatedAt"');
    expect(s.sendAdminNotification).toHaveBeenCalledWith(
      expect.stringContaining('RAD ETILDI'),
    );
  });
});

describe('Kiruvchi webhook — Elchi standarti imzosi', () => {
  const ELCHI = {
    ...LDG,
    slug: 'kompaniya',
    dispatch_config: { template: 'elchi_standard' },
    webhook_secret: 'enc',
    webhook_id_header: 'x-elchi-delivery-id',
  };
  const body = JSON.stringify({
    event: 'shipment.status',
    external_ref: 'A1',
    status: 'delivered',
  });

  function receiver() {
    return svc({
      decryptCredential: () => 'whsec_x',
      isWebhookPreviousSecretWithinWindow: () => false,
      saveWebhookLog: jest.fn().mockResolvedValue({ id: 'log1' }),
      webhookLogRepo: { findOne: jest.fn().mockResolvedValue(null) },
      applyVerifiedWebhook: jest
        .fn()
        .mockResolvedValue({ ok: true, code: 200 }),
      alertRejectedSignature: jest.fn().mockResolvedValue(true),
    });
  }

  it("to'g'ri imzo — qabul, delivery id replay himoyasi uchun o'qiladi", async () => {
    const s = receiver();
    s.integrationRepo.findOne.mockResolvedValue(ELCHI);
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await s.receiveWebhook({
      slug: 'kompaniya',
      raw_body: body,
      headers: {
        'X-Elchi-Timestamp': ts,
        'X-Elchi-Signature': signElchiStandardWebhook('whsec_x', ts, body),
        'X-Elchi-Delivery-Id': 'dlv-1',
      },
    });
    expect(res).toEqual({ ok: true, code: 200 });
    expect(s.saveWebhookLog).toHaveBeenCalledWith(
      expect.objectContaining({ delivery_id: 'dlv-1', signature_valid: true }),
    );
  });

  it("noto'g'ri imzo — 401 va admin ogohlantirishi", async () => {
    const s = receiver();
    s.integrationRepo.findOne.mockResolvedValue(ELCHI);
    const res = await s.receiveWebhook({
      slug: 'kompaniya',
      raw_body: body,
      headers: {
        'x-elchi-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-elchi-signature': 'a'.repeat(64),
      },
    });
    expect(res).toEqual({ ok: false, code: 401, reason: 'invalid_signature' });
    expect(s.alertRejectedSignature).toHaveBeenCalledWith(ELCHI, 'no_match');
    expect(s.applyVerifiedWebhook).not.toHaveBeenCalled();
  });
});
