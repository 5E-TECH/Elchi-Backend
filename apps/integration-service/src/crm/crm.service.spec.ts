/* eslint-disable @typescript-eslint/require-await -- soxta repo/adapterlar async */
// Shifrlash kaliti servis yaratilganda o'qiladi — importdan OLDIN.
process.env.INTEGRATION_CREDENTIAL_SECRET =
  process.env.INTEGRATION_CREDENTIAL_SECRET ?? 'x'.repeat(40);

import { RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { CrmService } from './crm.service';
import { CrmSecretBox } from './crm-secret';
import { CrmApiError } from './crm-http';
import type { CrmDeal, StoredCrmConfig } from './crm.types';

/**
 * CRM ULAGICHI XIZMATI — maxfiy havola, fon ishlovi, dublikat to'sig'i,
 * xarita va sabablar, preview (buyurtmasiz), webhook o'rnatish, natijani
 * CRM'ga qaytarish. CRM — soxta adapter, order/logistics — soxta RMQ.
 */

const box = new CrmSecretBox();
const INBOUND = 'inb0und-secret-token-0123456789abcdef';

const DISTRICTS = [
  {
    id: '12',
    name: 'Chilonzor tumani',
    region_id: '1',
    region: { name: 'Toshkent shahri' },
    sato_code: '1726294',
  },
  {
    id: '45',
    name: 'Qibray tumani',
    region_id: '2',
    region: { name: 'Toshkent viloyati' },
    sato_code: '1727233',
  },
  {
    id: '99',
    name: 'Eski tuman',
    region_id: '2',
    region: { name: 'X' },
    isDeleted: true,
  },
];

function amoConfig(over: Partial<StoredCrmConfig> = {}): StoredCrmConfig {
  return {
    provider: 'amocrm',
    base_url: 'https://mebelsavdo.amocrm.ru',
    token: box.encrypt('AMO-TOKEN'),
    pipeline_id: '7482913',
    create_stage_id: '61234502',
    field_map: {
      address: 'lead.cf.583920',
      district: 'lead.cf.583921',
      items: 'products',
    },
    district_value_map: {},
    result_stage_map: {
      sold: '142',
      canceled: '143',
      rollback: null,
      waiting: null,
    },
    add_note: true,
    inbound_token: box.encrypt(INBOUND),
    ...over,
  };
}

function integrationRow(over: Record<string, unknown> = {}) {
  return {
    id: '42',
    slug: 'mebel-amo',
    name: 'Mebel · amoCRM',
    isDeleted: false,
    is_active: true,
    webhook_enabled: true,
    market_id: '7',
    crm_config: amoConfig(),
    ...over,
  } as any;
}

function makeDeal(
  over: Partial<CrmDeal> = {},
  values: CrmDeal['values'] = {},
): CrmDeal {
  const v = {
    'lead.name': 'Divan',
    'lead.price': 250000,
    'lead.cf.583920': 'Chilonzor 7-kvartal',
    'lead.cf.583921': 'Chilonzor',
    'contact.name': 'Dilnoza Karimova',
    'contact.PHONE': '+998 90 123 45 67',
    ...values,
  };
  return {
    id: '20431',
    name: 'Divan',
    pipeline_id: '7482913',
    stage_id: '61234502',
    price: 250000,
    contact_id: '9',
    values: v,
    raw: { ...v, 'lead.cf.583921': '1001' },
    products: [{ name: 'Divan', quantity: 1, price: 250000 }],
    url: 'https://mebelsavdo.amocrm.ru/leads/detail/20431',
    ...over,
  };
}

function memoryEvents() {
  const rows: any[] = [];
  let seq = 0;
  const matches = (row: any, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) =>
      v !== null && typeof v === 'object' ? true : String(row[k]) === String(v),
    );
  return {
    rows,
    findOne: jest.fn(
      async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null,
    ),
    create: jest.fn((dto: any) => ({ ...dto })),
    save: jest.fn(async (row: any) => {
      if (!row.id) {
        if (
          rows.some(
            (r) =>
              r.integration_id === row.integration_id &&
              r.deal_id === row.deal_id,
          )
        ) {
          throw Object.assign(new Error('dup'), { code: '23505' });
        }
        row.id = String(++seq);
        row.createdAt = new Date();
        rows.push(row);
      }
      row.updatedAt = new Date();
      return row;
    }),
    find: jest.fn(async ({ where }: any) =>
      rows.filter((r) => matches(r, where ?? {})),
    ),
    findAndCount: jest.fn(async ({ where, skip, take }: any) => {
      const list = rows.filter((r) => matches(r, where ?? {}));
      return [list.slice(skip, skip + take), list.length];
    }),
    count: jest.fn(
      async ({ where }: any) => rows.filter((r) => matches(r, where)).length,
    ),
    delete: jest.fn(async () => ({ affected: 0 })),
  };
}

function setup(
  opts: {
    integration?: any;
    deal?: CrmDeal | Error;
    orderReply?: unknown;
    claimConflict?: boolean;
  } = {},
) {
  const integration =
    'integration' in opts ? opts.integration : integrationRow();
  const integrationRepo: any = {
    findOne: jest.fn(async () => integration),
    update: jest.fn(async () => undefined),
  };
  const events = memoryEvents();
  const dealRefRepo: any = {
    create: jest.fn((dto: any) => ({ ...dto })),
    save: jest.fn(async (row: any) => {
      if (opts.claimConflict)
        throw Object.assign(new Error('dup'), { code: '23505' });
      return { id: 'ref1', ...row };
    }),
    update: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
  };
  const syncQueueRepo: any = { count: jest.fn(async () => 3) };
  const adapter = {
    provider: 'amocrm',
    getAccount: jest.fn(async () => ({ name: 'Mebel savdo' })),
    listPipelines: jest.fn(async () => [
      {
        id: '7482913',
        name: 'Onlayn savdo',
        stages: [{ id: '61234502', name: 'Tayyor', sort: 1 }],
      },
    ]),
    listFields: jest.fn(async () => [
      {
        ref: 'lead.cf.583921',
        name: 'Tuman',
        entity: 'deal',
        type: 'select',
        enums: [
          { id: '1001', value: 'Chilonzor' },
          { id: '1002', value: 'Qibrai' },
          { id: '1003', value: 'Marsdagi' },
        ],
      },
    ]),
    getDeal: jest.fn(async () => {
      const d = opts.deal ?? makeDeal();
      if (d instanceof Error) throw d;
      return d;
    }),
    findLatestDealId: jest.fn(async () => '20431'),
    moveDeal: jest.fn(async () => undefined),
    addNote: jest.fn(async () => undefined),
    installWebhook: jest.fn(async () => true),
    uninstallWebhook: jest.fn(async () => true),
  };
  const factory: any = { create: jest.fn(() => adapter) };
  const activityLog: any = { log: jest.fn(async () => undefined) };
  const orderSend = jest.fn((pattern: { cmd: string }) => {
    if (pattern.cmd === 'order.find_by_id') {
      return of({
        statusCode: 200,
        data: { id: '58420', total_price: 250000 },
      });
    }
    const reply = opts.orderReply ?? {
      data: { created: [{ id: '58420', external_id: '20431' }], skipped: [] },
    };
    return reply instanceof Error ? throwError(() => reply) : of(reply);
  });
  const logisticsSend = jest.fn(() => of({ data: DISTRICTS }));
  const service = new CrmService(
    integrationRepo,
    events as any,
    dealRefRepo,
    syncQueueRepo,
    factory,
    activityLog,
    { send: orderSend } as any,
    { send: logisticsSend } as any,
  );
  return {
    service,
    integration,
    integrationRepo,
    events,
    dealRefRepo,
    adapter,
    factory,
    orderSend,
    activityLog,
  };
}

const AMO_FORM = (
  stage = '61234502',
  pipeline = '7482913',
  subdomain = 'mebelsavdo',
) =>
  Buffer.from(
    [
      'leads[status][0][id]=20431',
      `leads[status][0][status_id]=${stage}`,
      `leads[status][0][pipeline_id]=${pipeline}`,
      `account[subdomain]=${subdomain}`,
    ].join('&'),
  ).toString('base64');

describe('CrmService — kiruvchi bitim', () => {
  it('noto`g`ri slug yoki kalit — 404 (qaysi biri — aytilmaydi)', async () => {
    const { service, adapter } = setup();
    await expect(
      service.receiveWebhook({
        slug: 'mebel-amo',
        token: 'wrong',
        raw_body_base64: AMO_FORM(),
      }),
    ).resolves.toMatchObject({ ok: false, code: 404, reason: 'not_found' });
    const none = setup({ integration: null });
    await expect(
      none.service.receiveWebhook({
        slug: 'x',
        token: INBOUND,
        raw_body_base64: AMO_FORM(),
      }),
    ).resolves.toMatchObject({ code: 404 });
    expect(adapter.getDeal).not.toHaveBeenCalled();
  });

  it('to`g`ri kalit: tez 200, fonda bitim → buyurtma (normalized, strict), natija yoziladi', async () => {
    const { service, orderSend, events, dealRefRepo, activityLog } = setup();
    const res = await service.receiveWebhook({
      slug: 'mebel-amo',
      token: INBOUND,
      raw_body_base64: AMO_FORM(),
      content_type: 'application/x-www-form-urlencoded',
    });
    expect(res).toEqual({ ok: true, code: 200, accepted: 1, reason: null });
    expect(events.rows[0]).toMatchObject({
      deal_id: '20431',
      status: 'pending',
    });

    await service.drain();
    const call = orderSend.mock.calls.find(
      ([p]) => p.cmd === 'order.receive_external',
    )!;
    expect(call[1]).toEqual({
      integration_id: '42',
      orders: [
        {
          id: '20431',
          full_name: 'Dilnoza Karimova',
          phone: '+998901234567',
          address: 'Chilonzor 7-kvartal',
          district: '12',
          total_price: 250000,
          comment: null,
          items: [{ name: 'Divan', quantity: 1 }],
        },
      ],
      options: { strict: true, normalized: true },
    });
    expect(dealRefRepo.save).toHaveBeenCalledTimes(1);
    expect(dealRefRepo.update).toHaveBeenCalledWith(
      { id: 'ref1' },
      { order_id: '58420' },
    );
    expect(events.rows[0]).toMatchObject({
      status: 'created',
      order_id: '58420',
      deal_name: 'Divan',
    });
    expect(activityLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        entity_id: '58420',
        new_value: expect.objectContaining({
          source: 'crm_connector',
          deal_id: '20431',
        }),
      }),
    );
  });

  it('amoCRM: boshqa bosqich — API`siz `ignored/wrong_stage`; boshqa voronka — yozilmaydi', async () => {
    const { service, adapter, events } = setup();
    await service.receiveWebhook({
      slug: 'mebel-amo',
      token: INBOUND,
      raw_body_base64: AMO_FORM('61234501'),
    });
    await service.receiveWebhook({
      slug: 'mebel-amo',
      token: INBOUND,
      raw_body_base64: AMO_FORM('1', '999'),
    });
    await service.drain();
    expect(adapter.getDeal).not.toHaveBeenCalled();
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      status: 'ignored',
      reason: 'wrong_stage',
      stage_id: '61234501',
    });
  });

  it('boshqa amoCRM akkaunti — 403; ulanish o`chiq — 200, ishlanmaydi', async () => {
    const a = setup();
    await expect(
      a.service.receiveWebhook({
        slug: 'mebel-amo',
        token: INBOUND,
        raw_body_base64: AMO_FORM(undefined, undefined, 'begona'),
      }),
    ).resolves.toMatchObject({ code: 403, reason: 'account_mismatch' });

    const b = setup({ integration: integrationRow({ is_active: false }) });
    await expect(
      b.service.receiveWebhook({
        slug: 'mebel-amo',
        token: INBOUND,
        raw_body_base64: AMO_FORM(),
      }),
    ).resolves.toEqual({
      ok: true,
      code: 200,
      accepted: 0,
      reason: 'inactive',
    });
    expect(b.adapter.getDeal).not.toHaveBeenCalled();
  });

  it('dublikat: buyurtma bo`lgan bitim qayta ishlanmaydi; band qilish to`qnashuvi — `duplicate`', async () => {
    const a = setup();
    a.events.rows.push({
      id: '1',
      integration_id: '42',
      deal_id: '20431',
      status: 'created',
      order_id: '1',
      attempts: 1,
    });
    await expect(
      a.service.receiveWebhook({
        slug: 'mebel-amo',
        token: INBOUND,
        raw_body_base64: AMO_FORM(),
      }),
    ).resolves.toMatchObject({ accepted: 0 });
    await a.service.drain();
    expect(a.adapter.getDeal).not.toHaveBeenCalled();

    const b = setup({ claimConflict: true });
    await b.service.receiveWebhook({
      slug: 'mebel-amo',
      token: INBOUND,
      raw_body_base64: AMO_FORM(),
    });
    await b.service.drain();
    expect(
      b.orderSend.mock.calls.some(([p]) => p.cmd === 'order.receive_external'),
    ).toBe(false);
    expect(b.events.rows[0]).toMatchObject({
      status: 'ignored',
      reason: 'duplicate',
    });
  });

  it.each([
    ['phone_missing', makeDeal({}, { 'contact.PHONE': null })],
    ['district_unresolved', makeDeal({}, { 'lead.cf.583921': 'Marsdagi' })],
    ['price_invalid', makeDeal({}, { 'lead.price': 0 })],
  ])(
    'to`siq `%s` — buyurtma YARATILMAYDI, sabab yoziladi',
    async (reason, deal) => {
      const { service, orderSend, events, dealRefRepo } = setup({ deal });
      await service.receiveWebhook({
        slug: 'mebel-amo',
        token: INBOUND,
        raw_body_base64: AMO_FORM(),
      });
      await service.drain();
      expect(
        orderSend.mock.calls.some(([p]) => p.cmd === 'order.receive_external'),
      ).toBe(false);
      expect(dealRefRepo.save).not.toHaveBeenCalled();
      expect(events.rows[0]).toMatchObject({ status: 'skipped', reason });
      if (reason === 'district_unresolved') {
        expect(events.rows[0].meta).toMatchObject({
          district_value: 'Marsdagi',
        });
      }
    },
  );

  it('order-service rad etsa — band qilish bo`shatiladi; qabul yopiq — `intake_closed`; CRM xatosi — `api_error`', async () => {
    const a = setup({
      orderReply: {
        data: {
          created: [],
          skipped: [{ external_id: '20431', reason: 'customer_create_failed' }],
        },
      },
    });
    await a.service.processDeal(a.integration, '20431', 'test');
    expect(a.dealRefRepo.delete).toHaveBeenCalledWith({ id: 'ref1' });
    expect(a.events.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'customer_create_failed',
    });

    const closed = new RpcException({
      statusCode: 409,
      code: 'ORDER_INTAKE_CLOSED',
      message: 'Bugungi qabul yopilgan',
      reopens_at: '2026-12-07T00:00:00+05:00',
    });
    const b = setup({ orderReply: closed });
    await b.service.processDeal(b.integration, '20431', 'test');
    expect(b.dealRefRepo.delete).toHaveBeenCalled();
    expect(b.events.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'intake_closed',
    });

    const c = setup({ deal: new CrmApiError('Unauthorized', 401) });
    await c.service.processDeal(c.integration, '20431', 'test');
    expect(c.events.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'api_error',
    });
    expect(c.events.rows[0].detail).toContain('amoCRM kalitni rad etdi');
  });

  it('`created` qatori keyingi `wrong_stage` bilan almashtirilmaydi', async () => {
    const { service, integration, events } = setup({
      deal: makeDeal({ stage_id: '142' }),
    });
    events.rows.push({
      id: '1',
      integration_id: '42',
      deal_id: '20431',
      status: 'created',
      order_id: '58420',
      attempts: 1,
    });
    const row = await service.processDeal(integration, '20431', 'status');
    expect(row).toMatchObject({ status: 'created', order_id: '58420' });
  });

  it('Bitrix24: application_token mos emas — 401; to`g`ri — qabul, webhook belgilanadi', async () => {
    const cfg: StoredCrmConfig = {
      provider: 'bitrix24',
      base_url: 'https://firma.bitrix24.uz',
      webhook_url: box.encrypt(
        'https://firma.bitrix24.uz/rest/1/abc123def456/',
      ),
      category_id: '0',
      create_stage_id: 'PREPARATION',
      field_map: {},
      district_value_map: {},
      result_stage_map: {},
      bitrix_application_token: box.encrypt('k3y9app0token77'),
      inbound_token: box.encrypt(INBOUND),
    };
    const body = (token: string) =>
      Buffer.from(
        `event=ONCRMDEALUPDATE&data[FIELDS][ID]=1187&auth[domain]=firma.bitrix24.uz&auth[application_token]=${token}`,
      ).toString('base64');
    const { service, integrationRepo } = setup({
      integration: integrationRow({ slug: 'bx', crm_config: cfg }),
      deal: makeDeal({ id: '1187', pipeline_id: '0', stage_id: 'NEW' }),
    });
    await expect(
      service.receiveWebhook({
        slug: 'bx',
        token: INBOUND,
        raw_body_base64: body('wrong-token-1'),
      }),
    ).resolves.toMatchObject({ code: 401, reason: 'bad_application_token' });
    await expect(
      service.receiveWebhook({
        slug: 'bx',
        token: INBOUND,
        raw_body_base64: body('k3y9app0token77'),
      }),
    ).resolves.toMatchObject({ code: 200, accepted: 1 });
    expect(integrationRepo.update).toHaveBeenCalledWith(
      { id: '42' },
      {
        crm_config: expect.objectContaining({
          webhook_installed_at: expect.any(String),
        }),
      },
    );
    await service.drain();
  });
});

describe('CrmService — ulash ustasi', () => {
  it('preview — oxirgi bitim xaritalanadi, buyurtma YARATILMAYDI', async () => {
    const { service, orderSend, adapter, dealRefRepo } = setup();
    const res: any = await service.preview('42');
    expect(adapter.findLatestDealId).toHaveBeenCalledWith(
      '7482913',
      '61234502',
    );
    expect(res.data.order_preview).toMatchObject({
      customer_name: 'Dilnoza Karimova',
      phone: '+998901234567',
      district_id: '12',
      district_name: 'Chilonzor tumani',
      total_price: 250000,
    });
    expect(res.data.reason).toBeNull();
    expect(res.data.deal).toMatchObject({ id: '20431', in_create_stage: true });
    expect(
      orderSend.mock.calls.some(([p]) => p.cmd === 'order.receive_external'),
    ).toBe(false);
    expect(dealRefRepo.save).not.toHaveBeenCalled();
  });

  it('tuman tavsiyalari: saqlangan, aniq, taxminiy va moslanmagan qiymatlar', async () => {
    const { service } = setup({
      integration: integrationRow({
        crm_config: amoConfig({ district_value_map: { Marsdagi: '45' } }),
      }),
    });
    const res: any = await service.districtSuggestions('42');
    expect(res.data.items).toEqual([
      expect.objectContaining({
        value: 'Chilonzor',
        enum_id: '1001',
        district_id: '12',
        match: 'exact',
      }),
      expect.objectContaining({
        value: 'Qibrai',
        district_id: '45',
        match: 'fuzzy',
      }),
      expect.objectContaining({
        value: 'Marsdagi',
        district_id: '45',
        match: 'saved',
      }),
    ]);
    expect(res.data).toMatchObject({ is_list: true, matched: 3, total: 3 });
  });

  it('connect-test: muvaffaqiyat va o`zbekcha xato (yozuvsiz)', async () => {
    const { service, factory, adapter } = setup();
    const ok: any = await service.connectTest({
      provider: 'amocrm',
      base_url: 'mebelsavdo.amocrm.ru',
      token: 'long-lived-token-abcdefghijkl',
    });
    expect(factory.create).toHaveBeenCalledWith({
      provider: 'amocrm',
      base_url: 'https://mebelsavdo.amocrm.ru',
      token: 'long-lived-token-abcdefghijkl',
    });
    expect(ok.data).toMatchObject({
      ok: true,
      account_name: 'Mebel savdo',
      pipelines: [expect.any(Object)],
    });

    adapter.getAccount.mockRejectedValueOnce(
      new CrmApiError('Unauthorized', 401),
    );
    const bad: any = await service.connectTest({
      provider: 'amocrm',
      base_url: 'mebelsavdo.amocrm.ru',
      token: 'long-lived-token-abcdefghijkl',
    });
    expect(bad.data).toMatchObject({
      ok: false,
      error: expect.stringContaining('amoCRM kalitni rad etdi'),
    });

    const badUrl: any = await service.connectTest({
      provider: 'amocrm',
      base_url: 'evil.com',
      token: 'x',
    });
    expect(badUrl.data.ok).toBe(false);
  });

  it('install-webhook: amoCRM — avtomatik (maxfiy havola), Bitrix24 — qo`lda yo`riqnoma; manzil yo`q — 503', async () => {
    const prev = process.env.PUBLIC_API_BASE_URL;
    process.env.PUBLIC_API_BASE_URL = 'https://api.elchi.uz/';
    try {
      const a = setup();
      const res: any = await a.service.installWebhook('42');
      expect(a.adapter.installWebhook).toHaveBeenCalledWith(
        `https://api.elchi.uz/webhooks/crm/mebel-amo/${INBOUND}`,
      );
      expect(res.data).toMatchObject({ installed: true, manual: false });
      expect(res.data.url).not.toContain(INBOUND);
      const saved = a.integrationRepo.update.mock.calls.at(-1)[1].crm_config;
      expect(box.decrypt(saved.webhook_destination)).toContain(INBOUND);
      expect(saved.webhook_installed_at).toEqual(expect.any(String));

      const b = setup({
        integration: integrationRow({
          slug: 'bx',
          crm_config: {
            ...amoConfig(),
            provider: 'bitrix24',
            token: null,
            webhook_url: box.encrypt(
              'https://f.bitrix24.uz/rest/1/abcdefgh12/',
            ),
          },
        }),
      });
      const manual: any = await b.service.installWebhook('42');
      expect(manual.data).toMatchObject({
        manual: true,
        url: `https://api.elchi.uz/webhooks/crm/bx/${INBOUND}`,
        events: ['ONCRMDEALADD', 'ONCRMDEALUPDATE'],
      });
      expect(b.adapter.installWebhook).not.toHaveBeenCalled();

      delete process.env.PUBLIC_API_BASE_URL;
      await expect(setup().service.installWebhook('42')).rejects.toBeInstanceOf(
        RpcException,
      );
    } finally {
      if (prev === undefined) delete process.env.PUBLIC_API_BASE_URL;
      else process.env.PUBLIC_API_BASE_URL = prev;
    }
  });

  it('CRM ulagichi yo`q ulanish — 400', async () => {
    const { service } = setup({
      integration: integrationRow({ crm_config: null }),
    });
    await expect(service.fields('42')).rejects.toBeInstanceOf(RpcException);
  });
});

describe('CrmService — CRM sahifasi va natija', () => {
  it('reprocess: xarita tuzatilgach bitim buyurtmaga aylanadi; created — 409', async () => {
    const { service, events, integration } = setup({
      deal: makeDeal({}, { 'lead.cf.583921': 'Marsdagi' }),
    });
    await service.processDeal(integration, '20431', 'status');
    expect(events.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'district_unresolved',
    });

    integration.crm_config = amoConfig({
      district_value_map: { Marsdagi: '45' },
    });
    const res: any = await service.reprocessDealEvent('42', events.rows[0].id);
    expect(res.data).toMatchObject({
      status: 'created',
      order_id: '58420',
      reason: null,
    });
    await expect(
      service.reprocessDealEvent('42', events.rows[0].id),
    ).rejects.toBeInstanceOf(RpcException);
  });

  it('summary va ro`yxat (sabab matni, CRM havolasi)', async () => {
    const { service, events } = setup();
    events.rows.push(
      {
        id: '1',
        integration_id: '42',
        deal_id: '1',
        status: 'created',
        attempts: 1,
      },
      {
        id: '2',
        integration_id: '42',
        deal_id: '2',
        status: 'skipped',
        reason: 'phone_missing',
        attempts: 1,
      },
    );
    const sum: any = await service.summary('42');
    expect(sum.data).toMatchObject({
      deals_received: 2,
      orders_created: 1,
      skipped: 1,
      results_sent: 3,
      results_failed: 3,
    });
    const list: any = await service.listDealEvents('42', {});
    expect(list.data.items).toEqual([
      expect.objectContaining({
        deal_id: '2',
        reason_text: "Telefon bo'sh",
        deal_url: 'https://mebelsavdo.amocrm.ru/leads/detail/2',
      }),
    ]);
  });

  it('sendResult: bosqichga o`tkazish + izoh («Elchi #58420: sotildi, 250 000 so`m»)', async () => {
    const { service, integration, adapter } = setup();
    const res: any = await service.sendResult(integration, {
      order_id: '58420',
      external_order_id: '20431',
      action: 'sold',
    });
    expect(adapter.moveDeal).toHaveBeenCalledWith('20431', '142', '7482913');
    expect(adapter.addNote).toHaveBeenCalledWith(
      '20431',
      "Elchi #58420: sotildi, 250 000 so'm",
    );
    expect(res.data).toMatchObject({ stage_id: '142', action: 'sold' });

    adapter.moveDeal.mockClear();
    await service.sendResult(integration, {
      order_id: '58420',
      external_order_id: '20431',
      action: 'waiting',
    });
    expect(adapter.moveDeal).not.toHaveBeenCalled();
    expect(adapter.addNote).toHaveBeenLastCalledWith(
      '20431',
      "Elchi #58420: kutilmoqda, 250 000 so'm",
    );
  });

  it('retryDue: osilgan `pending` va vaqtinchalik sabablar qayta ishlanadi', async () => {
    const { service, events, adapter } = setup();
    const old = new Date(Date.now() - 60 * 60 * 1000);
    events.rows.push({
      id: '1',
      integration_id: '42',
      deal_id: '20431',
      status: 'pending',
      attempts: 0,
      updatedAt: old,
    });
    // `find` soxtasi operatorlarni tekshirmaydi — natija sonini emas, ishlovni tekshiramiz.
    const scheduled = await service.retryDue(new Date());
    expect(scheduled).toBeGreaterThanOrEqual(1);
    await service.drain();
    expect(adapter.getDeal).toHaveBeenCalled();
    expect(events.rows[0]).toMatchObject({ status: 'created' });
  });
});
