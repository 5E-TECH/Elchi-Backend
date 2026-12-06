import { AmoCrmAdapter } from './amocrm.adapter';
import { Bitrix24Adapter, resetBitrixFieldsCache } from './bitrix24.adapter';
import { CrmApiError, CrmHttpClient, resetCrmHttpThrottle } from './crm-http';

/**
 * amoCRM va Bitrix24 adapterlari — HTTP soxta (`fetch` ni almashtiramiz),
 * haqiqiy tarmoq YO'Q. Har so'rov yozib olinadi: manzil, usul, sarlavha,
 * tana.
 */

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
};
type Route = (
  call: Call,
) =>
  | { status?: number; body?: unknown; headers?: Record<string, string> }
  | undefined;

function fakeHttp(route: Route, minIntervalMs = 0) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetch = jest.fn((url: string, init: RequestInit) => {
    const call: Call = {
      url,
      method: String(init.method),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const res = route(call) ?? { status: 404, body: { title: 'Not found' } };
    const status = res.status ?? 200;
    return Promise.resolve(
      new Response(
        status === 204 || res.body === undefined
          ? null
          : JSON.stringify(res.body),
        { status, headers: res.headers },
      ),
    );
  });
  const http = new CrmHttpClient({
    minIntervalMs,
    fetch: fetch as unknown as (
      url: string,
      init: RequestInit,
    ) => Promise<Response>,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return { http, calls, sleeps };
}

const AMO = 'https://mebelsavdo.amocrm.ru';

beforeEach(() => {
  resetCrmHttpThrottle();
  resetBitrixFieldsCache();
});

describe('amoCRM adapteri', () => {
  it('voronkalar bosqichlari bilan (tartib bo`yicha), Bearer kalit', async () => {
    const { http, calls } = fakeHttp((c) =>
      c.url.endsWith('/api/v4/leads/pipelines')
        ? {
            body: {
              _embedded: {
                pipelines: [
                  {
                    id: 2,
                    name: 'Ulgurji',
                    sort: 20,
                    _embedded: {
                      statuses: [{ id: 142, name: 'Yetkazildi', sort: 10000 }],
                    },
                  },
                  {
                    id: 7482913,
                    name: 'Onlayn savdo',
                    sort: 10,
                    _embedded: {
                      statuses: [
                        { id: 61234502, name: 'Yetkazishga tayyor', sort: 20 },
                        { id: 61234501, name: 'Yangi', sort: 10 },
                      ],
                    },
                  },
                ],
              },
            },
          }
        : undefined,
    );
    const pipelines = await new AmoCrmAdapter(
      AMO,
      'TOKEN',
      http,
    ).listPipelines();
    expect(calls[0].headers.Authorization).toBe('Bearer TOKEN');
    expect(pipelines.map((p) => p.name)).toEqual(['Onlayn savdo', 'Ulgurji']);
    expect(pipelines[0].stages).toEqual([
      { id: '61234501', name: 'Yangi', sort: 10 },
      { id: '61234502', name: 'Yetkazishga tayyor', sort: 20 },
    ]);
  });

  it('maydonlar: bitim va kontakt (ro`yxat qiymatlari bilan), sahifalab', async () => {
    const { http, calls } = fakeHttp((c) => {
      if (c.url.includes('/leads/custom_fields?limit=250&page=1')) {
        return {
          body: {
            _embedded: {
              custom_fields: [
                { id: 583920, name: 'Yetkazish manzili', type: 'text' },
                {
                  id: 583921,
                  name: 'Tuman',
                  type: 'select',
                  enums: [
                    { id: 1001, value: 'Chilonzor' },
                    { id: 1002, value: 'Qibray' },
                  ],
                },
              ],
            },
            _links: { next: { href: '...page=2' } },
          },
        };
      }
      if (c.url.includes('/leads/custom_fields?limit=250&page=2')) {
        return {
          body: {
            _embedded: {
              custom_fields: [{ id: 583922, name: 'Izoh', type: 'textarea' }],
            },
          },
        };
      }
      if (c.url.includes('/contacts/custom_fields')) {
        return {
          body: {
            _embedded: {
              custom_fields: [
                { id: 11, name: 'Телефон', code: 'PHONE', type: 'multitext' },
                { id: 13, name: 'Manzil', type: 'text' },
              ],
            },
          },
        };
      }
      return undefined;
    });
    const fields = await new AmoCrmAdapter(AMO, 'T', http).listFields();
    expect(
      calls.filter((c) => c.url.includes('/leads/custom_fields')),
    ).toHaveLength(2);
    const refs = fields.map((f) => f.ref);
    expect(refs).toEqual(
      expect.arrayContaining([
        'lead.name',
        'lead.price',
        'lead.cf.583920',
        'lead.cf.583921',
        'lead.cf.583922',
        'contact.name',
        'contact.PHONE',
        'contact.PHONE.2',
        'contact.cf.13',
        'products',
      ]),
    );
    // PHONE maxsus maydoni `contact.PHONE` bo'lib chiqadi, takrorlanmaydi.
    expect(refs).not.toContain('contact.cf.11');
    expect(fields.find((f) => f.ref === 'lead.cf.583921')?.enums).toEqual([
      { id: '1001', value: 'Chilonzor' },
      { id: '1002', value: 'Qibray' },
    ]);
  });

  it('bitim: kontakt telefonlari, ro`yxat qiymati (matn + id), katalog mahsulotlari', async () => {
    const { http, calls } = fakeHttp((c) => {
      if (
        c.url.endsWith('/api/v4/leads/20431?with=contacts,catalog_elements')
      ) {
        return {
          body: {
            id: 20431,
            name: 'Divan',
            price: 250000,
            status_id: 61234502,
            pipeline_id: 7482913,
            custom_fields_values: [
              {
                field_id: 583920,
                field_name: 'Manzil',
                values: [{ value: 'Chilonzor 7-kvartal' }],
              },
              {
                field_id: 583921,
                field_name: 'Tuman',
                values: [{ value: 'Qibray', enum_id: 1002 }],
              },
            ],
            _embedded: {
              contacts: [
                { id: 5, is_main: false },
                { id: 9, is_main: true },
              ],
              catalog_elements: [
                { id: 301, metadata: { quantity: 2, catalog_id: 77 } },
              ],
            },
          },
        };
      }
      if (c.url.endsWith('/api/v4/contacts/9')) {
        return {
          body: {
            id: 9,
            name: 'Dilnoza Karimova',
            custom_fields_values: [
              {
                field_id: 11,
                field_code: 'PHONE',
                values: [
                  { value: '+998 90 123 45 67', enum_code: 'MOB' },
                  { value: '+998711234567' },
                ],
              },
            ],
          },
        };
      }
      if (c.url.includes('/api/v4/catalogs/77/elements?filter[id][]=301')) {
        return {
          body: {
            _embedded: {
              elements: [
                {
                  id: 301,
                  name: 'Divan "Comfort"',
                  custom_fields_values: [
                    { field_code: 'PRICE', values: [{ value: 125000 }] },
                  ],
                },
              ],
            },
          },
        };
      }
      return undefined;
    });
    const deal = await new AmoCrmAdapter(AMO, 'T', http).getDeal('20431');
    expect(calls.some((c) => c.url.endsWith('/contacts/9'))).toBe(true);
    expect(deal).toMatchObject({
      id: '20431',
      name: 'Divan',
      pipeline_id: '7482913',
      stage_id: '61234502',
      price: 250000,
      contact_id: '9',
      url: 'https://mebelsavdo.amocrm.ru/leads/detail/20431',
      products: [{ name: 'Divan "Comfort"', quantity: 2, price: 125000 }],
    });
    expect(deal.values).toMatchObject({
      'lead.price': 250000,
      'lead.cf.583920': 'Chilonzor 7-kvartal',
      'lead.cf.583921': 'Qibray',
      'contact.name': 'Dilnoza Karimova',
      'contact.PHONE': '+998 90 123 45 67',
      'contact.PHONE.2': '+998711234567',
    });
    expect(deal.raw['lead.cf.583921']).toBe('1002');
  });

  it('bitim yo`q (204) — NOT_FOUND xatosi', async () => {
    const { http } = fakeHttp(() => ({ status: 204 }));
    await expect(
      new AmoCrmAdapter(AMO, 'T', http).getDeal('1'),
    ).rejects.toMatchObject({
      isNotFound: true,
    });
  });

  it('bosqichga o`tkazish (PATCH), izoh (note), webhook o`rnatish/o`chirish', async () => {
    const { http, calls } = fakeHttp(() => ({ status: 200, body: {} }));
    const amo = new AmoCrmAdapter(AMO, 'T', http);
    await amo.moveDeal('20431', '142', '7482913');
    await amo.addNote('20431', "Elchi #58420: sotildi, 250 000 so'm");
    await amo.installWebhook('https://api.elchi.uz/webhooks/crm/mebel/tok');
    await amo.uninstallWebhook('https://api.elchi.uz/webhooks/crm/mebel/tok');
    expect(calls.map((c) => `${c.method} ${c.url.replace(AMO, '')}`)).toEqual([
      'PATCH /api/v4/leads/20431',
      'POST /api/v4/leads/20431/notes',
      'POST /api/v4/webhooks',
      'DELETE /api/v4/webhooks',
    ]);
    expect(calls[0].body).toEqual({ status_id: 142, pipeline_id: 7482913 });
    expect(calls[1].body).toEqual([
      {
        note_type: 'common',
        params: { text: "Elchi #58420: sotildi, 250 000 so'm" },
      },
    ]);
    expect(calls[2].body).toEqual({
      destination: 'https://api.elchi.uz/webhooks/crm/mebel/tok',
      settings: ['add_lead', 'status_lead'],
    });
  });

  it('429 — kutib qayta uriniladi; 401 — xato (kalit chiqmaydi)', async () => {
    let n = 0;
    const { http, sleeps } = fakeHttp(() =>
      ++n === 1
        ? {
            status: 429,
            body: { title: 'Too Many Requests' },
            headers: { 'retry-after': '2' },
          }
        : { body: { name: 'Mebel savdo' } },
    );
    await expect(
      new AmoCrmAdapter(AMO, 'T', http).getAccount(),
    ).resolves.toEqual({
      name: 'Mebel savdo',
    });
    expect(sleeps).toContain(2000);

    const denied = fakeHttp(() => ({
      status: 401,
      body: { title: 'Unauthorized' },
    }));
    const err = await new AmoCrmAdapter(AMO, 'SECRET', denied.http)
      .getAccount()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CrmApiError);
    expect((err as CrmApiError).status).toBe(401);
    expect(JSON.stringify((err as CrmApiError).response)).not.toContain(
      'SECRET',
    );
  });

  it('tezlik chegarasi: bir host`ga ketma-ket so`rovlar orasida kutish', async () => {
    const { http, sleeps } = fakeHttp(() => ({ body: { name: 'x' } }), 150);
    const amo = new AmoCrmAdapter(AMO, 'T', http);
    await amo.getAccount();
    await amo.getAccount();
    expect(sleeps.some((ms) => ms > 0 && ms <= 150)).toBe(true);
  });
});

const BX = 'https://firma.bitrix24.uz/rest/1/abc123def456/';

describe('Bitrix24 adapteri', () => {
  const dealFields = {
    TITLE: { type: 'string', title: 'Название' },
    OPPORTUNITY: { type: 'double', title: 'Сумма' },
    UF_CRM_TUMAN: {
      type: 'enumeration',
      formLabel: 'Tuman',
      items: [
        { ID: '45', VALUE: 'Chilonzor' },
        { ID: '46', VALUE: 'Qibray' },
      ],
    },
    UF_CRM_ADDR: { type: 'address', formLabel: 'Manzil' },
  };

  it('yo`nalishlar va bosqichlar (crm.category.list + crm.status.list)', async () => {
    const { http, calls } = fakeHttp((c) => {
      if (c.url.endsWith('crm.category.list.json')) {
        return {
          body: {
            result: { categories: [{ id: 3, name: 'Onlayn', sort: 200 }] },
          },
        };
      }
      if (c.url.endsWith('crm.status.list.json')) {
        const entity = (c.body as { filter: { ENTITY_ID: string } }).filter
          .ENTITY_ID;
        return {
          body: {
            result:
              entity === 'DEAL_STAGE'
                ? [{ STATUS_ID: 'NEW', NAME: 'Yangi', SORT: 10 }]
                : [
                    { STATUS_ID: 'C3:WON', NAME: 'Yetkazildi', SORT: 60 },
                    { STATUS_ID: 'C3:PREPARATION', NAME: 'Tayyor', SORT: 20 },
                  ],
          },
        };
      }
      return undefined;
    });
    const pipelines = await new Bitrix24Adapter(BX, http).listPipelines();
    expect(calls[0].url).toBe(`${BX}crm.category.list.json`);
    expect(calls[0].body).toEqual({ entityTypeId: 2 });
    expect(pipelines).toEqual([
      {
        id: '0',
        name: "Umumiy yo'nalish",
        stages: [{ id: 'NEW', name: 'Yangi', sort: 10 }],
      },
      {
        id: '3',
        name: 'Onlayn',
        stages: [
          { id: 'C3:PREPARATION', name: 'Tayyor', sort: 20 },
          { id: 'C3:WON', name: 'Yetkazildi', sort: 60 },
        ],
      },
    ]);
  });

  it('maydonlar: UF ro`yxat qiymatlari, kontakt telefoni, mahsulotlar', async () => {
    const { http } = fakeHttp((c) => {
      if (c.url.endsWith('crm.deal.fields.json'))
        return { body: { result: dealFields } };
      if (c.url.endsWith('crm.contact.fields.json'))
        return { body: { result: {} } };
      return undefined;
    });
    const fields = await new Bitrix24Adapter(BX, http).listFields();
    expect(fields.find((f) => f.ref === 'deal.UF_CRM_TUMAN')).toEqual({
      ref: 'deal.UF_CRM_TUMAN',
      name: 'Tuman',
      entity: 'deal',
      type: 'enumeration',
      enums: [
        { id: '45', value: 'Chilonzor' },
        { id: '46', value: 'Qibray' },
      ],
    });
    expect(fields.map((f) => f.ref)).toEqual(
      expect.arrayContaining([
        'deal.OPPORTUNITY',
        'contact.FULL_NAME',
        'contact.PHONE',
        'products',
      ]),
    );
  });

  it('bitim: ro`yxat ID → matn, manzil maydoni, kontakt telefonlari, mahsulot qatorlari', async () => {
    const { http } = fakeHttp((c) => {
      if (c.url.endsWith('crm.deal.get.json')) {
        return {
          body: {
            result: {
              ID: '1187',
              TITLE: 'Divan',
              STAGE_ID: 'C3:PREPARATION',
              CATEGORY_ID: '3',
              OPPORTUNITY: '250000.00',
              CONTACT_ID: '77',
              UF_CRM_TUMAN: '46',
              UF_CRM_ADDR: 'Qibray, Bobur ko`chasi 5|41.38;69.46|12',
            },
          },
        };
      }
      if (c.url.endsWith('crm.deal.fields.json'))
        return { body: { result: dealFields } };
      if (c.url.endsWith('crm.contact.fields.json'))
        return { body: { result: {} } };
      if (c.url.endsWith('crm.contact.get.json')) {
        return {
          body: {
            result: {
              ID: '77',
              NAME: 'Dilnoza',
              LAST_NAME: 'Karimova',
              PHONE: [
                { ID: '1', VALUE: '+998901234567', VALUE_TYPE: 'MOBILE' },
                { ID: '2', VALUE: '712345678' },
              ],
            },
          },
        };
      }
      if (c.url.endsWith('crm.deal.productrows.get.json')) {
        return {
          body: {
            result: [{ PRODUCT_NAME: 'Divan', QUANTITY: 1, PRICE: 250000 }],
          },
        };
      }
      return undefined;
    });
    const deal = await new Bitrix24Adapter(BX, http).getDeal('1187');
    expect(deal).toMatchObject({
      id: '1187',
      pipeline_id: '3',
      stage_id: 'C3:PREPARATION',
      price: 250000,
      contact_id: '77',
      url: 'https://firma.bitrix24.uz/crm/deal/details/1187/',
      products: [{ name: 'Divan', quantity: 1, price: 250000 }],
    });
    expect(deal.values).toMatchObject({
      'deal.UF_CRM_TUMAN': 'Qibray',
      'deal.UF_CRM_ADDR': 'Qibray, Bobur ko`chasi 5',
      'contact.FULL_NAME': 'Dilnoza Karimova',
      'contact.PHONE': '+998901234567',
      'contact.PHONE.2': '712345678',
    });
    expect(deal.raw['deal.UF_CRM_TUMAN']).toBe('46');
  });

  it('yo`q bitim — NOT_FOUND; noto`g`ri havola — 401', async () => {
    const missing = fakeHttp(() => ({
      status: 400,
      body: { error: '', error_description: 'Not found' },
    }));
    await expect(
      new Bitrix24Adapter(BX, missing.http).getDeal('9'),
    ).rejects.toMatchObject({
      isNotFound: true,
    });
    const denied = fakeHttp(() => ({
      status: 401,
      body: {
        error: 'INVALID_CREDENTIALS',
        error_description: 'Invalid request credentials',
      },
    }));
    await expect(
      new Bitrix24Adapter(BX, denied.http).getAccount(),
    ).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_CREDENTIALS',
    });
  });

  it('bosqich (crm.deal.update), izoh (timeline), webhook — qo`lda', async () => {
    const { http, calls } = fakeHttp(() => ({ body: { result: true } }));
    const bx = new Bitrix24Adapter(BX, http);
    await bx.moveDeal('1187', 'C3:WON');
    await bx.addNote('1187', "Elchi #58420: sotildi, 250 000 so'm");
    await expect(bx.installWebhook()).resolves.toBe(false);
    expect(calls[0]).toMatchObject({
      url: `${BX}crm.deal.update.json`,
      body: { id: '1187', fields: { STAGE_ID: 'C3:WON' } },
    });
    expect(calls[1]).toMatchObject({
      url: `${BX}crm.timeline.comment.add.json`,
      body: {
        fields: {
          ENTITY_ID: 1187,
          ENTITY_TYPE: 'deal',
          COMMENT: "Elchi #58420: sotildi, 250 000 so'm",
        },
      },
    });
  });

  it('QUERY_LIMIT_EXCEEDED (503) — kutib qayta uriniladi', async () => {
    let n = 0;
    const { http, sleeps } = fakeHttp(() =>
      ++n === 1
        ? {
            status: 503,
            body: {
              error: 'QUERY_LIMIT_EXCEEDED',
              error_description: 'Too many requests',
            },
          }
        : { body: { result: { ID: '1' } } },
    );
    await expect(new Bitrix24Adapter(BX, http).getAccount()).resolves.toEqual({
      name: 'firma.bitrix24.uz',
    });
    expect(sleeps).toContain(1000);
  });
});
