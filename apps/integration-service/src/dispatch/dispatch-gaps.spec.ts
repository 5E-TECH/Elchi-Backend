/* eslint-disable @typescript-eslint/unbound-method -- jest mock assertlari */
import { of } from 'rxjs';
import { RpcException } from '@nestjs/microservices';
import { IntegrationServiceService } from '../integration-service.service';
import { normalizeDispatchConfig } from './dispatch-templates';
import {
  buildTestParcel,
  isSameOrigin,
  redactedExcerpt,
} from './dispatch-test';

/**
 * 2-XIL YETKAZUVCHI — dizayn bo'shliqlari (2026-12-06):
 *  - «Sinov posilkasi bilan tekshirish» (faqat sinov rejimi, sirsiz);
 *  - «Oqim» sanoqlari;
 *  - davriy navbat tekshiruvi (hodisa yo'qolsa);
 *  - `/dispatch` uchun bog'langan kuryerlar ro'yxati;
 *  - sozlamani keyin tahrirlash (qismlab birlashtirish, eski kalit qolmaydi).
 */

type Row = Record<string, any>;

const KEY = 'ldg_live_key_1234567890';

const LDG: Row = {
  id: '7',
  slug: 'fcargo-ldg',
  name: 'FCargo (LDG)',
  role: 'carrier',
  is_active: true,
  courier_user_id: '604',
  api_key: KEY,
  api_url: 'https://api.fcargo.uz/api/client/v1',
  base_url: 'https://api.fcargo.uz/api/client/v1',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  courier_linked_at: new Date('2026-12-01T00:00:00Z'),
  dispatch_config: {
    template: 'ldg',
    tenant_domain: 'elchi',
    sandbox: true,
    sandbox_api_url: 'https://sandbox.fcargo.uz/api/client/v1',
    sender: {
      name: 'Elchi',
      phone: '+998712000000',
      region_soato: '1726',
      district_soato: '1726294',
      address: 'Chilonzor',
    },
  },
};

function fakeResponse(status: number, body: unknown) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(text),
  };
}

function svc(over: Row = {}, integration: Row | null = LDG) {
  const s = Object.create(IntegrationServiceService.prototype) as Row;
  Object.assign(
    s,
    {
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      activityLog: { log: jest.fn().mockResolvedValue(undefined) },
      integrationRepo: {
        findOne: jest.fn().mockResolvedValue(integration),
        save: jest.fn(),
      },
      shipmentRepo: {
        findOne: jest.fn().mockResolvedValue(null),
        find: jest.fn().mockResolvedValue([]),
        create: jest.fn((d: Row) => ({ ...d })),
        save: jest.fn((d: Row) => Promise.resolve({ id: 's1', ...d })),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      },
      syncQueueRepo: { save: jest.fn() },
      decryptCredential: (v: string | null) => v,
      assertOutboundUrlSafe: jest.fn().mockResolvedValue(undefined),
      outboundFetch: jest.fn(),
      kickDispatchQueue: jest.fn(),
      auditActor: () => ({}),
    },
    over,
  );
  return s;
}

const rpcError = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Row;
  }
  throw new Error('xato kutilgan edi');
};

describe('testDispatchParcel — sinov posilkasi', () => {
  it('⭐ saqlangan ulanish: faqat sinov serveriga, javob va kuzatuv raqami, kalit chiqmaydi', async () => {
    const s = svc();
    s.outboundFetch.mockResolvedValue(
      fakeResponse(201, {
        success: true,
        data: {
          order_id: 9912,
          tracking_number: 'FC-778812',
          status: { code: 'CREATED' },
          echo_key: KEY,
          api_key: 'something',
        },
      }),
    );
    const res = await s.testDispatchParcel({ integration_id: '7' });
    const [url, init] = s.outboundFetch.mock.calls[0];
    expect(url).toBe('https://sandbox.fcargo.uz/api/client/v1/orders');
    expect(init.method).toBe('POST');
    expect(init.headers['X-API-Key']).toBe(KEY);
    const body = JSON.parse(init.body);
    expect(body.external_order_id).toMatch(/^elchi-test-/);
    expect(body.payment.cod_amount).toBe(0);
    expect(body.receiver.phone).toBe('+998712000000');

    expect(res.data).toEqual(
      expect.objectContaining({
        ok: true,
        http_status: 201,
        external_ref: '9912',
        tracking_number: 'FC-778812',
        provider_status: 'CREATED',
        error: null,
        template: 'ldg',
        sandbox: true,
      }),
    );
    // Javobda ham, jurnalda ham kalit yo'q.
    expect(JSON.stringify(res)).not.toContain(KEY);
    expect(res.data.response_excerpt).toContain('"api_key":"***"');
    expect(res.data.request).toEqual({
      method: 'POST',
      url: 'https://sandbox.fcargo.uz/api/client/v1/orders',
      body: expect.any(Object),
    });
    expect(JSON.stringify(s.activityLog.log.mock.calls)).not.toContain(KEY);
    // Hech narsa yozilmaydi: posilka qatori ham, navbat ham.
    expect(s.shipmentRepo.save).not.toHaveBeenCalled();
    expect(s.shipmentRepo.update).not.toHaveBeenCalled();
    expect(s.syncQueueRepo.save).not.toHaveBeenCalled();
    expect(s.assertOutboundUrlSafe).toHaveBeenCalledWith(
      'https://sandbox.fcargo.uz/api/client/v1/orders',
    );
  });

  it('⭐ yaratish formasidan (saqlanmagan) — tana yaratish bilan bir xil, hech narsa saqlanmaydi', async () => {
    const s = svc({}, null);
    s.outboundFetch.mockResolvedValue(
      fakeResponse(200, { id: 'sh-1', tracking_number: 'ELX-1' }),
    );
    const res = await s.testDispatchParcel({
      dto: {
        name: 'Ekspress',
        base_url: 'https://api.ekspress.uz',
        api_key: 'std_key_abcdef',
        dispatch_config: {
          template: 'elchi_standard',
          sandbox: true,
          sandbox_api_url: 'https://sandbox.ekspress.uz',
          sender: {
            name: 'Elchi',
            phone: '+998712000000',
            region_soato: '1726',
            district_soato: '1726294',
          },
        },
      },
    });
    const [url, init] = s.outboundFetch.mock.calls[0];
    expect(url).toBe('https://sandbox.ekspress.uz/shipments');
    expect(init.headers.Authorization).toBe('Bearer std_key_abcdef');
    expect(JSON.parse(init.body).test).toBe(true);
    expect(res.data.ok).toBe(true);
    expect(res.data.tracking_number).toBe('ELX-1');
    expect(s.integrationRepo.findOne).not.toHaveBeenCalled();
    expect(s.integrationRepo.save).not.toHaveBeenCalled();
  });

  it.each([
    ['sinov rejimi o`chiq', { ...LDG.dispatch_config, sandbox: false }],
    [
      'sinov manzili yo`q',
      { ...LDG.dispatch_config, sandbox_api_url: undefined },
    ],
    [
      'sinov manzili asosiysi bilan bir xil',
      {
        ...LDG.dispatch_config,
        sandbox_api_url: 'https://API.fcargo.uz/other',
      },
    ],
    ['custom shablon', { endpoint: '/x', sandbox: true }],
    [
      'jo`natuvchi SOATO yo`q',
      { ...LDG.dispatch_config, sender: { name: 'E', phone: '+998' } },
    ],
  ])('%s — 400, tashqariga so`rov ketmaydi', async (_label, cfg) => {
    const s = svc({}, { ...LDG, dispatch_config: cfg });
    const err = await rpcError(s.testDispatchParcel({ integration_id: '7' }));
    expect(err.statusCode).toBe(400);
    expect(String(err.message)).toMatch(/\S/);
    expect(s.outboundFetch).not.toHaveBeenCalled();
  });

  it('kompaniya rad etsa — 200, ok=false, http_status va sabab', async () => {
    const s = svc();
    s.outboundFetch.mockResolvedValue(
      fakeResponse(422, { message: 'receiver.phone invalid' }),
    );
    const res = await s.testDispatchParcel({ integration_id: '7' });
    expect(res.data).toEqual(
      expect.objectContaining({
        ok: false,
        http_status: 422,
        error: 'receiver.phone invalid',
        tracking_number: null,
      }),
    );
  });

  it('javob kelmasa — ok=false, http_status null', async () => {
    const s = svc();
    const timeout = Object.assign(new Error('aborted'), {
      name: 'TimeoutError',
    });
    s.outboundFetch.mockRejectedValue(timeout);
    const res = await s.testDispatchParcel({ integration_id: '7' });
    expect(res.data.ok).toBe(false);
    expect(res.data.http_status).toBeNull();
    expect(res.data.error).toMatch(/javob bermadi/);
  });
});

describe('dispatch-test yordamchilari', () => {
  it('sintetik posilka jo`natuvchining o`ziga, COD 0', () => {
    const parcel = buildTestParcel(LDG.dispatch_config, 1_700_000_000_000);
    expect(parcel).toEqual(
      expect.objectContaining({
        order_id: expect.stringMatching(/^elchi-test-/),
        customer_phone: '+998712000000',
        region_soato: '1726',
        district_soato: '1726294',
        cod_amount: 0,
      }),
    );
  });

  it.each([
    ['https://api.fcargo.uz/v1', 'https://API.fcargo.uz/x', true],
    ['https://sandbox.fcargo.uz', 'https://api.fcargo.uz', false],
    ['https://a.uz:443/x', 'https://a.uz/y', true],
    ['', 'https://a.uz', false],
  ])('isSameOrigin(%s, %s) = %s', (a, b, same) => {
    expect(isSameOrigin(a, b)).toBe(same);
  });

  it('parcha: sir maydonlari va kalitning o`zi yashiriladi, uzunlik chegaralangan', () => {
    expect(
      redactedExcerpt('{"token":"t1","nested":{"secret":"s"},"x":"KEY123"}', [
        'KEY123',
      ]),
    ).toBe('{"token":"***","nested":{"secret":"***"},"x":"***"}');
    expect(redactedExcerpt('a'.repeat(5000), []).length).toBe(2000);
  });
});

describe('dispatchFlow — «Oqim» sanoqlari', () => {
  function flowSvc(raw: Row) {
    const calls: Array<[string, unknown, unknown?]> = [];
    const qb: Row = {};
    for (const name of [
      'select',
      'addSelect',
      'where',
      'andWhere',
      'setParameters',
    ]) {
      qb[name] = jest.fn((a: unknown, b?: unknown) => {
        calls.push([name, a, b]);
        return qb;
      });
    }
    qb.getRawOne = jest.fn().mockResolvedValue(raw);
    const s = svc({ shipmentRepo: { createQueryBuilder: () => qb } });
    return { s, calls };
  }

  it('⭐ biriktirildi → yuborildi → qabul → yetkazildi · bekor, sukut 30 kun', async () => {
    const { s, calls } = flowSvc({
      assigned: '1240',
      sent: '1238',
      accepted: '1236',
      delivered: '1090',
      cancelled: '98',
    });
    const before = Date.now();
    const flow = await s.dispatchFlow('7');
    expect(flow).toEqual(
      expect.objectContaining({
        days: 30,
        assigned: 1240,
        sent: 1238,
        accepted: 1236,
        delivered: 1090,
        cancelled: 98,
      }),
    );
    const since = new Date(flow.since).getTime();
    expect(before - since).toBeGreaterThanOrEqual(30 * 86_400_000 - 1000);
    const where = calls.find(
      ([n, a]) => n === 'where' && a === 's.integration_id = :id',
    );
    expect(where?.[2]).toEqual({ id: '7' });
    const params = calls.find(([n]) => n === 'setParameters')?.[1] as Row;
    expect(params.delivered).toEqual(['sold', 'paid', 'partly_paid', 'closed']);
    expect(params.cancelStatuses).toEqual([
      'cancelled',
      'cancelled (sent)',
      'returned_to_market',
    ]);
  });

  it.each([
    [7, 7],
    [9999, 365],
    ['abc', 30],
    [0, 30],
  ])('davr %p kun → %p', async (input, days) => {
    const { s } = flowSvc({});
    const flow = await s.dispatchFlow('7', input);
    expect(flow.days).toBe(days);
    expect(flow.assigned).toBe(0);
  });
});

describe('sweepCarrierDispatch — hodisa yo`qolsa navbatga', () => {
  const links = (rows: Row[]) =>
    jest
      .fn()
      .mockResolvedValue(
        new Map(rows.map((row) => [String(row.courier_user_id), row])),
      );

  it('⭐ qatori yo`q posilkalar navbatga, qatori borlari tegilmaydi', async () => {
    const send = jest.fn(() => of({ data: { ids: ['11', '12', '13'] } }));
    const s = svc({
      orderClient: { send },
      linkedCarrierIntegrations: links([LDG]),
    });
    s.shipmentRepo.find.mockResolvedValue([{ id: 'x', order_id: '12' }]);
    const res = await s.sweepCarrierDispatch({ lookbackHours: 24, limit: 50 });
    expect(res).toEqual({ integrations: 1, checked: 3, queued: 2, failed: 0 });
    const [, payload] = send.mock.calls[0] as unknown as [Row, Row];
    expect(payload).toEqual(
      expect.objectContaining({ courier_id: '604', limit: 50 }),
    );
    const since = new Date(payload.assigned_since).getTime();
    expect(Date.now() - since).toBeLessThanOrEqual(24 * 3_600_000 + 1000);
    expect(
      s.shipmentRepo.save.mock.calls.map((c: Row[]) => c[0].order_id),
    ).toEqual(['11', '13']);
    expect(s.shipmentRepo.save.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        integration_id: '7',
        dispatch_state: 'queued',
        meta: expect.objectContaining({ reason: 'sweep' }),
      }),
    );
    expect(s.kickDispatchQueue).toHaveBeenCalled();
  });

  it('ulanish yaratilishidan oldingi biriktirishlar ko`rilmaydi', async () => {
    const send = jest.fn(() => of({ data: { ids: [] } }));
    const fresh = { ...LDG, createdAt: new Date(Date.now() - 3_600_000) };
    const s = svc({
      orderClient: { send },
      linkedCarrierIntegrations: links([fresh]),
    });
    await s.sweepCarrierDispatch({ lookbackHours: 72 });
    const [, payload] = send.mock.calls[0] as unknown as [Row, Row];
    expect(new Date(payload.assigned_since).getTime()).toBe(
      fresh.createdAt.getTime(),
    );
  });

  it('⭐ mavjud kuryer keyin bog`langan — undan oldingi biriktirishlar ko`rilmaydi', async () => {
    const send = jest.fn(() => of({ data: { ids: [] } }));
    const linked = {
      ...LDG,
      courier_linked_at: new Date(Date.now() - 600_000),
    };
    const s = svc({
      orderClient: { send },
      linkedCarrierIntegrations: links([linked]),
    });
    await s.sweepCarrierDispatch({ lookbackHours: 72 });
    const [, payload] = send.mock.calls[0] as unknown as [Row, Row];
    expect(new Date(payload.assigned_since).getTime()).toBe(
      linked.courier_linked_at.getTime(),
    );
  });

  it('bog`lash vaqti yo`q — tekshiruv o`tkazib yuboriladi (xavfsiz tomon)', async () => {
    const send = jest.fn(() => of({ data: { ids: ['11'] } }));
    const s = svc({
      orderClient: { send },
      linkedCarrierIntegrations: links([{ ...LDG, courier_linked_at: null }]),
    });
    const res = await s.sweepCarrierDispatch();
    expect(res.integrations).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('avtomatik jo`natish o`chiq / ulanish o`chiq — tekshirilmaydi', async () => {
    const send = jest.fn(() => of({ data: { ids: ['11'] } }));
    const s = svc({
      orderClient: { send },
      linkedCarrierIntegrations: links([
        {
          ...LDG,
          dispatch_config: { ...LDG.dispatch_config, auto_dispatch: false },
        },
        { ...LDG, id: '8', courier_user_id: '605', is_active: false },
      ]),
    });
    const res = await s.sweepCarrierDispatch();
    expect(res.integrations).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('order-service javob bermasa — failed, boshqa ish yo`q', async () => {
    const send = jest.fn(() => of(null));
    const s = svc({
      orderClient: { send },
      linkedCarrierIntegrations: links([LDG]),
    });
    const res = await s.sweepCarrierDispatch();
    expect(res).toEqual({ integrations: 1, checked: 0, queued: 0, failed: 1 });
    expect(s.shipmentRepo.save).not.toHaveBeenCalled();
    expect(s.kickDispatchQueue).not.toHaveBeenCalled();
  });
});

describe('listDispatchCarrierLinks — /dispatch kuryer tanlovi', () => {
  it('⭐ sirsiz: kuryer, ulanish, shablon, avtomatik jo`natish', async () => {
    const s = svc({
      linkedCarrierIntegrations: jest.fn().mockResolvedValue(
        new Map([
          ['604', LDG],
          [
            '605',
            {
              ...LDG,
              id: '9',
              name: 'Ekspress',
              courier_user_id: '605',
              dispatch_config: {
                template: 'elchi_standard',
                auto_dispatch: false,
              },
            },
          ],
        ]),
      ),
    });
    const res = await s.listDispatchCarrierLinks();
    expect(res.data.items).toEqual([
      {
        courier_user_id: '605',
        integration_id: '9',
        name: 'Ekspress',
        template: 'elchi_standard',
        auto_dispatch: false,
      },
      {
        courier_user_id: '604',
        integration_id: '7',
        name: 'FCargo (LDG)',
        template: 'ldg',
        auto_dispatch: true,
      },
    ]);
    expect(JSON.stringify(res)).not.toContain(KEY);
    expect(JSON.stringify(res)).not.toContain('sandbox');
  });
});

describe('sozlamani keyin tahrirlash — dispatch_config qismlab', () => {
  const current = LDG.dispatch_config;

  it('⭐ faqat telefon — qolgan jo`natuvchi, tenant, sinov manzili, posilka saqlanadi', () => {
    const next = normalizeDispatchConfig(
      { sender: { phone: '+998711111111' } },
      { ...current, package_defaults: { weight_kg: 2, length_cm: 40 } },
    );
    expect(next).toEqual({
      ...current,
      package_defaults: { weight_kg: 2, length_cm: 40 },
      sender: { ...current.sender, phone: '+998711111111' },
    });
  });

  it('posilka o`lchami qismlab, tenant va sinov rejimi alohida', () => {
    const next = normalizeDispatchConfig(
      {
        package_defaults: { width_cm: 25 },
        tenant_domain: 'elchi2',
        sandbox: false,
      },
      { ...current, package_defaults: { weight_kg: 2 } },
    );
    expect(next.package_defaults).toEqual(
      expect.objectContaining({ weight_kg: 2, width_cm: 25 }),
    );
    expect(next.tenant_domain).toBe('elchi2');
    expect(next.sandbox).toBe(false);
    // Sinov manzili saqlanadi — keyin yana yoqilsa shu ishlatiladi.
    expect(next.sandbox_api_url).toBe(current.sandbox_api_url);
    expect(next.sender).toEqual(current.sender);
  });

  it('⭐ sinov manzili va manzil `null` / bo`sh — tozalanadi; majburiy maydon bo`sh — o`zgarmaydi', () => {
    const next = normalizeDispatchConfig(
      {
        sandbox_api_url: null,
        sender: { address: '', name: '' },
      },
      current,
    );
    expect(next.sandbox_api_url).toBeUndefined();
    expect('sandbox_api_url' in next).toBe(false);
    expect(next.sender?.address).toBeUndefined();
    expect(next.sender?.name).toBe('Elchi');
  });
});

describe('updateIntegration — kalit almashtirilganda eskisi qolmaydi', () => {
  function updateSvc(row: Row) {
    const saved: Row[] = [];
    const s = Object.create(IntegrationServiceService.prototype) as Row;
    Object.assign(s, {
      integrationRepo: {
        findOne: jest.fn().mockResolvedValue(row),
        save: jest.fn((r: Row) => {
          saved.push({ ...r, credentials: { ...(r.credentials ?? {}) } });
          return Promise.resolve(r);
        }),
      },
      activityLog: {
        log: jest.fn().mockResolvedValue(undefined),
        logChange: jest.fn().mockResolvedValue(undefined),
      },
      primaryKey: Buffer.alloc(32, 7),
      allowPrivateHosts: true,
      attachMarkets: jest.fn((rows: unknown[]) => Promise.resolve(rows)),
      sanitizeIntegrationRow: (r: unknown) => r,
      tokenCache: new Map(),
      clearTokenCache: jest.fn(),
      assertOutboundUrlSafe: jest.fn().mockResolvedValue(undefined),
    });
    return { s, saved };
  }

  it('⭐ yangi api_key — ustunda ham, credentials nusxasida ham yangisi', async () => {
    const probe = updateSvc({});
    const oldEnc = probe.s.encryptCredential('old_key_123');
    const row: Row = {
      ...LDG,
      api_key: oldEnc,
      credentials: { auth_type: 'api_key', api_key: oldEnc },
      webhook_secret: probe.s.encryptCredential('whsec_x'),
      inbound_status_mapping: { DELIVERED: { status: 'sold' } },
      isDeleted: false,
    };
    const { s, saved } = updateSvc(row);
    await s.updateIntegration('7', {
      api_key: 'new_key_456',
      dispatch_config: { sender: { phone: '+998711111111' } },
    });
    const out = saved.at(-1)!;
    expect(s.decryptCredential(out.api_key)).toBe('new_key_456');
    expect(s.decryptCredential(out.credentials.api_key)).toBe('new_key_456');
    expect(JSON.stringify(out)).not.toContain(oldEnc);
    // Shablon sozlamasi qismlab birlashdi.
    expect(out.dispatch_config.sender).toEqual({
      ...LDG.dispatch_config.sender,
      phone: '+998711111111',
    });
    expect(out.dispatch_config.tenant_domain).toBe('elchi');
    expect(out.dispatch_config.sandbox_api_url).toBe(
      LDG.dispatch_config.sandbox_api_url,
    );
    // Shablon maydonlari buzilmadi.
    expect(out.inbound_status_mapping).toEqual(row.inbound_status_mapping);
  });

  it('⭐ kuryer bog`lansa / almashtirilsa — courier_linked_at yoziladi; uzilsa — null', async () => {
    const base = { ...LDG, courier_linked_at: null, isDeleted: false };
    const linked = updateSvc({ ...base });
    linked.s.resolveCourierLink = jest.fn().mockResolvedValue({
      courier_user_id: '777',
      name: 'Kuryer',
      created: false,
    });
    const before = Date.now();
    await linked.s.updateIntegration('7', { courier_user_id: '777' });
    const out = linked.saved.at(-1)!;
    expect(out.courier_user_id).toBe('777');
    expect(new Date(out.courier_linked_at).getTime()).toBeGreaterThanOrEqual(
      before,
    );

    const unlinked = updateSvc({
      ...base,
      courier_linked_at: new Date('2026-12-01T00:00:00Z'),
    });
    await unlinked.s.updateIntegration('7', { courier_user_id: null });
    const off = unlinked.saved.at(-1)!;
    expect(off.courier_user_id).toBeNull();
    expect(off.courier_linked_at).toBeNull();
  });

  it('ayni kuryer qayta yuborilsa — bog`lash vaqti o`zgarmaydi', async () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const { s, saved } = updateSvc({
      ...LDG,
      courier_linked_at: at,
      isDeleted: false,
    });
    s.resolveCourierLink = jest.fn();
    await s.updateIntegration('7', { courier_user_id: '604' });
    expect(s.resolveCourierLink).not.toHaveBeenCalled();
    expect(saved.at(-1)!.courier_linked_at).toBe(at);
  });

  it('kalitsiz PATCH — saqlangan kalit o`zgarmaydi', async () => {
    const probe = updateSvc({});
    const oldEnc = probe.s.encryptCredential('old_key_123');
    const { s, saved } = updateSvc({
      ...LDG,
      api_key: oldEnc,
      credentials: { api_key: oldEnc },
      webhook_secret: probe.s.encryptCredential('whsec_x'),
      isDeleted: false,
    });
    await s.updateIntegration('7', {
      dispatch_config: { auto_dispatch: false },
    });
    const out = saved.at(-1)!;
    expect(out.api_key).toBe(oldEnc);
    expect(out.credentials.api_key).toBe(oldEnc);
    expect(out.dispatch_config.auto_dispatch).toBe(false);
    expect(out.dispatch_config.sender).toEqual(LDG.dispatch_config.sender);
  });
});
