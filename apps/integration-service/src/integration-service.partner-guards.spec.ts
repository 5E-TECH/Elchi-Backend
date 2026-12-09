import {
  IntegrationServiceService,
  partnerCancelRequestId,
} from './integration-service.service';
import { Order_status } from '@app/common';

/**
 * 1-BOSQICH: HAMKOR YO'LINING IKKI QO'RIQCHISI.
 *
 * F3 — MARKET EGALIGI (IDOR). Ilgari `elchi_market_id` faqat MAVJUDLIGI
 * tekshirilardi. Har hamkor so'rovi ichkarida `Roles.SUPERADMIN` bilan
 * bajariladi, ya'ni tekshiruvsiz market id = to'liq huquqli IDOR: hamkor B
 * boshqa hamkorning yoki ichki marketning id'sini yozib, o'sha marketga
 * buyurtma va pul harakati yaratardi.
 *
 * F4 — BEKOR QILISH. `order.cancel` `WAITING` + pochta talab qiladi. Hamkor
 * posilkasi esa `NEW` da turadi va mijoz aynan shu oynada bekor qiladi.
 * Ilgari shu holatda `order.cancel` chaqirilib, xatosi yutilib hamkorga
 * 502 qaytardi.
 */

function svcWith(over: Record<string, unknown> = {}) {
  const svc = Object.create(
    IntegrationServiceService.prototype,
  ) as IntegrationServiceService & Record<string, any>;
  Object.assign(
    svc,
    {
      partnerMarketRefRepo: { findOne: jest.fn().mockResolvedValue(null) },
      partnerShipmentRefRepo: { findOne: jest.fn().mockResolvedValue(null) },
      identityClient: {},
      orderClient: {},
      activityLog: { log: jest.fn().mockResolvedValue(undefined) },
      rmqRequest: jest.fn().mockResolvedValue(null),
      rmqRequestStrict: jest.fn().mockResolvedValue({ data: { id: '1' } }),
      pluck: (o: any, k: string) => o?.data?.[k] ?? o?.[k],
      pluckId: (o: any) => o?.data?.id ?? o?.id ?? null,
    },
    over,
  );
  // (2026-11-09) hamkor `order.create` — `requestPartnerOrderCreate` (409
  // ORDER_INTAKE_CLOSED'ni o'tkazadi, qolgani `rmqRequest` bilan AYNI). Bu
  // spec'lar `order.create` ni `rmqRequest` mock'i orqali kuzatadi — o'shanga
  // yo'naltiramiz.
  if (!('requestPartnerOrderCreate' in over)) {
    svc.requestPartnerOrderCreate = (...args: unknown[]) =>
      (svc.rmqRequest as (...a: unknown[]) => unknown)(...args);
  }
  return svc;
}

const baseShipment = {
  partner_id: '7',
  external_order_id: 'EXT-1',
  elchi_market_id: '500',
  customer: { name: 'Ali', phone: '+998901234567' },
  district_id: '12',
  // fix3b (LC-13): `region_id` berilmasa u tumandan (logistika) aniqlanadi —
  // bu specda logistika klienti yo'q, shu bois raqamli viloyat beriladi.
  // Viloyatni aniqlash `fix3b-partner-shipment-region.spec.ts` da.
  region_id: '1',
  cod_amount: 100000,
};

describe("F3 — market egaligi (IDOR qo'riqchisi)", () => {
  it("⭐ bog'lanish YO'Q bo'lsa 403 — buyurtma YARATILMAYDI", async () => {
    const svc = svcWith();
    await expect(
      (svc as any).createPartnerShipment({ ...baseShipment }),
    ).rejects.toMatchObject({ error: { statusCode: 403 } });
    // Mijoz ham yaratilmasligi kerak — tekshiruv eng boshida turadi.
    expect((svc as any).rmqRequest).not.toHaveBeenCalled();
  });

  it('⭐ boshqa hamkorning marketi ham 403 — "yo\'q" bilan bir xil javob', async () => {
    /**
     * Ataylab: "mavjud emas" va "sizning emas" BIR XIL javob beradi. Aks
     * holda hamkor id'larni sanab chiqib qaysi market mavjudligini
     * aniqlay olardi.
     */
    const svc = svcWith({
      partnerMarketRefRepo: {
        // Repo `partner_id` bo'yicha filtrlaydi → boshqa hamkorda null.
        findOne: jest.fn().mockResolvedValue(null),
      },
    });
    await expect(
      (svc as any).createPartnerShipment({
        ...baseShipment,
        elchi_market_id: '999',
      }),
    ).rejects.toMatchObject({ error: { statusCode: 403 } });
  });

  it("egalik tekshiruvi `partner_id` VA `elchi_market_id` bo'yicha", async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    const svc = svcWith({ partnerMarketRefRepo: { findOne } });
    await expect(
      (svc as any).createPartnerShipment({ ...baseShipment }),
    ).rejects.toBeDefined();

    expect(findOne).toHaveBeenCalledWith({
      where: {
        partner_id: '7',
        elchi_market_id: '500',
        isDeleted: false,
      },
    });
  });

  it("bog'lanish BOR bo'lsa tekshiruvdan o'tadi", async () => {
    const svc = svcWith({
      partnerMarketRefRepo: {
        findOne: jest.fn().mockResolvedValue({ id: '1' }),
      },
      // Keyingi qadam (customer) `null` qaytarsa boshqa xato chiqadi —
      // bizga faqat 403 BO'LMAGANI muhim.
      rmqRequest: jest.fn().mockResolvedValue(null),
    });
    await expect(
      (svc as any).createPartnerShipment({ ...baseShipment }),
    ).rejects.not.toMatchObject({ error: { statusCode: 403 } });
  });
});

describe("F4 — bekor qilish holatga qarab yo'l tanlaydi", () => {
  const cancelSvc = (status: Order_status) =>
    svcWith({
      partnerShipmentRefRepo: {
        findOne: jest.fn().mockResolvedValue({
          order_id: '1001',
          partner_id: '7',
        }),
      },
      rmqRequest: jest.fn().mockResolvedValue({ data: { status } }),
      rmqRequestStrict: jest.fn().mockResolvedValue({ data: { id: '1001' } }),
    });

  it('⭐ NEW holatda `order.cancel_pre_delivery` chaqiriladi', async () => {
    const svc = cancelSvc(Order_status.NEW);
    await (svc as any).cancelPartnerShipment({
      partner_id: '7',
      shipment_id: '1001',
    });
    expect((svc as any).rmqRequestStrict).toHaveBeenCalledWith(
      expect.anything(),
      { cmd: 'order.cancel_pre_delivery' },
      expect.objectContaining({ order_id: '1001' }),
      expect.any(Number),
    );
  });

  it("CREATED holatda ham yetkazishdan oldingi yo'l", async () => {
    const svc = cancelSvc(Order_status.CREATED);
    await (svc as any).cancelPartnerShipment({
      partner_id: '7',
      shipment_id: '1001',
    });
    expect((svc as any).rmqRequestStrict).toHaveBeenCalledWith(
      expect.anything(),
      { cmd: 'order.cancel_pre_delivery' },
      expect.anything(),
      expect.any(Number),
    );
  });

  it("⭐ WAITING holatda ESKI yo'l (pochta/kassa qaytarishi bilan)", async () => {
    const svc = cancelSvc(Order_status.WAITING);
    await (svc as any).cancelPartnerShipment({
      partner_id: '7',
      shipment_id: '1001',
    });
    expect((svc as any).rmqRequestStrict).toHaveBeenCalledWith(
      expect.anything(),
      { cmd: 'order.cancel' },
      expect.objectContaining({ id: '1001' }),
      expect.any(Number),
    );
  });

  it('SOLD holatda umuman chaqirilmaydi — 409', async () => {
    const svc = cancelSvc(Order_status.SOLD);
    await expect(
      (svc as any).cancelPartnerShipment({
        partner_id: '7',
        shipment_id: '1001',
      }),
    ).rejects.toMatchObject({ error: { statusCode: 409 } });
    expect((svc as any).rmqRequestStrict).not.toHaveBeenCalled();
  });

  it("allaqachon bekor qilingan — idempotent, chaqiruv yo'q", async () => {
    const svc = cancelSvc(Order_status.CANCELLED);
    const res = (await (svc as any).cancelPartnerShipment({
      partner_id: '7',
      shipment_id: '1001',
    })) as { data: { idempotent?: boolean } };
    expect(res.data.idempotent).toBe(true);
    expect((svc as any).rmqRequestStrict).not.toHaveBeenCalled();
  });
});

describe('K3 — yorliq tokeni', () => {
  const shipSvc = (over: Record<string, unknown> = {}) =>
    svcWith({
      partnerMarketRefRepo: {
        findOne: jest.fn().mockResolvedValue({ id: '1' }),
      },
      partnerShipmentRefRepo: {
        findOne: jest.fn().mockResolvedValue(null),
        create: (x: unknown) => x,
        save: jest.fn().mockResolvedValue({}),
      },
      resolvePartnerOrderItems: jest.fn().mockResolvedValue([]),
      shipmentItemsComment: () => null,
      ...over,
    });

  /** `order.find_by_qr` → null (band emas), `identity.customer.create` → id. */
  const routed = (overrides: Record<string, unknown> = {}) =>
    jest.fn((_c: unknown, pattern: { cmd: string }) => {
      if (pattern.cmd === 'order.find_by_qr') {
        return Promise.resolve(overrides['order.find_by_qr'] ?? null);
      }
      if (pattern.cmd === 'identity.customer.create') {
        return Promise.resolve({ data: { id: 'c1' } });
      }
      if (pattern.cmd === 'order.create') {
        return Promise.resolve({ data: { id: '1001', status: 'new' } });
      }
      return Promise.resolve(null);
    });

  it("⭐ `label_token` berilsa `order.create` ga `qr_code_token` bo'lib ketadi", async () => {
    const rmqRequest = routed();
    const svc = shipSvc({ rmqRequest });

    await (svc as any).createPartnerShipment({
      ...baseShipment,
      label_token: 'abc12345',
    });

    const createCall = rmqRequest.mock.calls.find(
      (c: unknown[]) => (c[1] as { cmd: string }).cmd === 'order.create',
    );
    expect((createCall![2] as any).dto.qr_code_token).toBe('abc12345');
  });

  it("berilmasa `undefined` ketadi — Elchi o'z tokenini yaratadi", async () => {
    const rmqRequest = routed();
    const svc = shipSvc({ rmqRequest });

    await (svc as any).createPartnerShipment({ ...baseShipment });

    const createCall = rmqRequest.mock.calls.find(
      (c: unknown[]) => (c[1] as { cmd: string }).cmd === 'order.create',
    );
    expect((createCall![2] as any).dto.qr_code_token).toBeUndefined();
  });

  it("⭐ token BAND bo'lsa 409 — buyurtma yaratilmaydi", async () => {
    /**
     * `qr_code_token` bazada noyob EMAS. Ikki buyurtmada bir xil token
     * bo'lsa skan NOTO'G'RI posilkani topadi va operator boshqa buyurtmani
     * qabul qilib yuboradi.
     */
    const rmqRequest = routed({
      'order.find_by_qr': { data: { id: '777' } },
    });
    const svc = shipSvc({ rmqRequest });

    await expect(
      (svc as any).createPartnerShipment({
        ...baseShipment,
        label_token: 'band-token',
      }),
    ).rejects.toMatchObject({ error: { statusCode: 409 } });

    const createCall = rmqRequest.mock.calls.find(
      (c: unknown[]) => (c[1] as { cmd: string }).cmd === 'order.create',
    );
    expect(createCall).toBeUndefined();
  });

  it("⭐ to'qnashuv so'rovi `token` kaliti bilan ketadi", async () => {
    /**
     * `order.find_by_qr` payloadi `{ token }` — `{ qr_code_token }` EMAS
     * (`order-service.controller.ts:170`). Noto'g'ri nom bersak `data.token`
     * undefined bo'lib qo'riqchi JIMGINA ishlamasdi.
     */
    const rmqRequest = routed();
    const svc = shipSvc({ rmqRequest });

    await (svc as any).createPartnerShipment({
      ...baseShipment,
      label_token: 'abc12345',
    });

    const qrCall = rmqRequest.mock.calls.find(
      (c: unknown[]) => (c[1] as { cmd: string }).cmd === 'order.find_by_qr',
    );
    expect(qrCall![2]).toEqual({ token: 'abc12345' });
  });

  it("token bo'sh satr bo'lsa tekshiruv umuman qilinmaydi", async () => {
    const rmqRequest = routed();
    const svc = shipSvc({ rmqRequest });

    await (svc as any).createPartnerShipment({
      ...baseShipment,
      label_token: '   ',
    });

    const qrCall = rmqRequest.mock.calls.find(
      (c: unknown[]) => (c[1] as { cmd: string }).cmd === 'order.find_by_qr',
    );
    expect(qrCall).toBeUndefined();
  });
});

/**
 * E1 (Rizo qop auditi, 2026-12-09) — oldingi urinish buyurtmani yaratgan,
 * lekin bog'lanish (ref) saqlanmagan bo'lsa, qayta yuborishda yorliq tokeni
 * O'SHA yetim buyurtmada topiladi. Ilgari bu abadiy 409 edi (posilka Elchi'da
 * bor, hamkorda esa «yuborilmadi»). Endi: aynan shu posilka (market +
 * external_order_id + external manba) bo'lsa — davom etiladi va bog'lanish
 * yoziladi; boshqa buyurtma bo'lsa — avvalgidek 409.
 */
describe("E1 — o'z yetim posilkasi yorliq to'qnashuvi EMAS", () => {
  const orphanSvc = (clash: Record<string, unknown>) => {
    const save = jest.fn((x: unknown) => Promise.resolve(x));
    const rmqRequest = jest.fn((_c: unknown, pattern: { cmd: string }) => {
      if (pattern.cmd === 'order.find_by_qr') {
        return Promise.resolve({ data: clash });
      }
      if (pattern.cmd === 'identity.customer.create') {
        return Promise.resolve({ data: { id: 'c1' } });
      }
      if (pattern.cmd === 'order.create') {
        // order-service: kalit keshi / yetim-qidiruv O'SHA buyurtmani qaytaradi
        return Promise.resolve({ data: { id: '1001', status: 'new' } });
      }
      return Promise.resolve(null);
    });
    const svc = svcWith({
      partnerMarketRefRepo: {
        findOne: jest.fn().mockResolvedValue({ id: '1' }),
      },
      partnerShipmentRefRepo: {
        findOne: jest.fn().mockResolvedValue(null),
        create: (x: unknown) => x,
        save,
      },
      resolvePartnerOrderItems: jest.fn().mockResolvedValue([]),
      shipmentItemsComment: () => null,
      rmqRequest,
    });
    return { svc, rmqRequest, save };
  };
  const createCalls = (rmqRequest: jest.Mock) =>
    rmqRequest.mock.calls.filter(
      (c: unknown[]) => (c[1] as { cmd: string }).cmd === 'order.create',
    );

  it("⭐ token shu posilkaning yetim buyurtmasida — 409 EMAS, bog'lanish yoziladi", async () => {
    const { svc, rmqRequest, save } = orphanSvc({
      id: '1001',
      external_id: 'EXT-1',
      market_id: '500',
      source: 'external',
    });

    const res = (await (svc as any).createPartnerShipment({
      ...baseShipment,
      label_token: 'rizo-label-1',
    })) as { statusCode: number; data: { shipment_id: string } };

    expect(res.statusCode).toBe(201);
    expect(res.data.shipment_id).toBe('1001');
    expect(createCalls(rmqRequest)).toHaveLength(1);
    const createPayload = createCalls(rmqRequest)[0][2] as {
      request_id?: string;
    };
    expect(createPayload.request_id).toBe('partner:7:EXT-1');
    expect(save).toHaveBeenCalledWith({
      partner_id: '7',
      external_order_id: 'EXT-1',
      order_id: '1001',
    });
  });

  it.each([
    ['boshqa external_order_id', { external_id: 'EXT-2', market_id: '500' }],
    ['boshqa market', { external_id: 'EXT-1', market_id: '501' }],
    [
      'ichki (external emas) buyurtma',
      { external_id: 'EXT-1', market_id: '500', source: 'internal' },
    ],
  ])('%s — avvalgidek 409, buyurtma yaratilmaydi', async (_name, fields) => {
    const { svc, rmqRequest } = orphanSvc({
      id: '777',
      source: 'external',
      ...fields,
    });

    await expect(
      (svc as any).createPartnerShipment({
        ...baseShipment,
        label_token: 'rizo-label-1',
      }),
    ).rejects.toMatchObject({ error: { statusCode: 409 } });
    expect(createCalls(rmqRequest)).toHaveLength(0);
  });
});

/**
 * E2 — bekor qilish kaliti buyurtma versiyasi (`updatedAt`) bilan: rollbackdan
 * keyingi bekor qilish YANGI kalit oladi (eski «bekor qilindi» keshi yolg'on
 * 200 qaytarmaydi), bir urinishning takrori esa AYNI kalitni.
 */
describe('E2 — hamkor bekor qilish kaliti versiyali', () => {
  const waitingSvc = (updatedAt: unknown) =>
    svcWith({
      partnerShipmentRefRepo: {
        findOne: jest.fn().mockResolvedValue({
          order_id: '1001',
          partner_id: '7',
        }),
      },
      rmqRequest: jest.fn().mockResolvedValue({
        data: { status: Order_status.WAITING, updatedAt },
      }),
      rmqRequestStrict: jest.fn().mockResolvedValue({ data: { id: '1001' } }),
    });
  const sentKey = (svc: any) =>
    (svc.rmqRequestStrict as jest.Mock).mock.calls[0][2].request_id;

  it('⭐ `order.cancel` kaliti `updatedAt` versiyasini oladi', async () => {
    const svc = waitingSvc('2026-12-09T10:00:00.000Z');
    await (svc as any).cancelPartnerShipment({
      partner_id: '7',
      shipment_id: '1001',
    });
    expect(sentKey(svc)).toBe(
      `partner-cancel:7:1001:v${Date.parse('2026-12-09T10:00:00.000Z')}`,
    );
  });

  it('⭐ rollbackdan keyin (updatedAt o`zgardi) — BOSHQA kalit', async () => {
    const before = waitingSvc('2026-12-09T10:00:00.000Z');
    const after = waitingSvc('2026-12-09T10:05:00.000Z');
    for (const svc of [before, after]) {
      await (svc as any).cancelPartnerShipment({
        partner_id: '7',
        shipment_id: '1001',
      });
    }
    expect(sentKey(before)).not.toBe(sentKey(after));
  });

  it('ayni holatdagi takror — AYNI kalit', async () => {
    const a = waitingSvc('2026-12-09T10:00:00.000Z');
    const b = waitingSvc('2026-12-09T10:00:00.000Z');
    for (const svc of [a, b]) {
      await (svc as any).cancelPartnerShipment({
        partner_id: '7',
        shipment_id: '1001',
      });
    }
    expect(sentKey(a)).toBe(sentKey(b));
  });

  it.each([
    ['Date', new Date(1733738400000), 'partner-cancel:7:1001:v1733738400000'],
    [
      'ISO satr',
      '2024-12-09T10:00:00.000Z',
      'partner-cancel:7:1001:v1733738400000',
    ],
    ['yo`q', undefined, 'partner-cancel:7:1001'],
    ['yaroqsiz satr', 'not-a-date', 'partner-cancel:7:1001'],
    ['null', null, 'partner-cancel:7:1001'],
  ])('partnerCancelRequestId — %s', (_name, updatedAt, expected) => {
    expect(partnerCancelRequestId('7', '1001', updatedAt)).toBe(expected);
  });
});
