import {
  extractCrmWebhookEvents,
  parseCrmWebhookBody,
  parseFormBody,
} from './crm-webhook-parse';

/**
 * CRM xabarlari — amoCRM va Bitrix24 HAQIQIY ko'rinishidagi
 * `application/x-www-form-urlencoded` tanalar (PHP uslubidagi kalitlar).
 */

/** amoCRM: bitim bosqichi o'zgardi (2 ta bitim, ikkinchisi boshqa voronkada). */
const AMO_STATUS_BODY = [
  'leads%5Bstatus%5D%5B0%5D%5Bid%5D=20431',
  'leads%5Bstatus%5D%5B0%5D%5Bstatus_id%5D=61234502',
  'leads%5Bstatus%5D%5B0%5D%5Bpipeline_id%5D=7482913',
  'leads%5Bstatus%5D%5B0%5D%5Bold_status_id%5D=61234501',
  'leads%5Bstatus%5D%5B0%5D%5Bold_pipeline_id%5D=7482913',
  'leads%5Bstatus%5D%5B1%5D%5Bid%5D=20432',
  'leads%5Bstatus%5D%5B1%5D%5Bstatus_id%5D=555',
  'leads%5Bstatus%5D%5B1%5D%5Bpipeline_id%5D=999',
  'account%5Bsubdomain%5D=mebelsavdo',
  'account%5Bid%5D=29876543',
].join('&');

/** Bitrix24 chiquvchi webhook (ONCRMDEALUPDATE). */
const BITRIX_BODY = [
  'event=ONCRMDEALUPDATE',
  'event_handler_id=37',
  'data%5BFIELDS%5D%5BID%5D=1187',
  'ts=1764999999',
  'auth%5Bdomain%5D=firma.bitrix24.uz',
  'auth%5Bclient_endpoint%5D=https%3A%2F%2Ffirma.bitrix24.uz%2Frest%2F',
  'auth%5Bmember_id%5D=abc',
  'auth%5Bapplication_token%5D=k3y9app0token77',
].join('&');

describe('CRM xabarini o`qish', () => {
  it('amoCRM form tanasi → bitim hodisalari (voronka va bosqich bilan)', () => {
    const body = parseCrmWebhookBody(
      Buffer.from(AMO_STATUS_BODY),
      'application/x-www-form-urlencoded',
    );
    expect(body).not.toBeNull();
    const parsed = extractCrmWebhookEvents('amocrm', body!);
    expect(parsed.amo_subdomain).toBe('mebelsavdo');
    expect(parsed.events).toEqual([
      {
        deal_id: '20431',
        event: 'status',
        stage_id: '61234502',
        pipeline_id: '7482913',
      },
      {
        deal_id: '20432',
        event: 'status',
        stage_id: '555',
        pipeline_id: '999',
      },
    ]);
  });

  it('amoCRM: bitta bitim add + status — oxirgi holat qoladi', () => {
    const text = [
      'leads[add][0][id]=7',
      'leads[add][0][status_id]=1',
      'leads[add][0][pipeline_id]=2',
      'leads[status][0][id]=7',
      'leads[status][0][status_id]=3',
      'leads[status][0][pipeline_id]=2',
    ].join('&');
    const parsed = extractCrmWebhookEvents('amocrm', parseFormBody(text));
    expect(parsed.events).toEqual([
      { deal_id: '7', event: 'status', stage_id: '3', pipeline_id: '2' },
    ]);
  });

  it('Bitrix24 form tanasi → bitim id, application_token, portal', () => {
    const body = parseCrmWebhookBody(Buffer.from(BITRIX_BODY), null);
    const parsed = extractCrmWebhookEvents('bitrix24', body!);
    expect(parsed.events).toEqual([{ deal_id: '1187', event: 'update' }]);
    expect(parsed.bitrix_application_token).toBe('k3y9app0token77');
    expect(parsed.bitrix_domain).toBe('firma.bitrix24.uz');
  });

  it('Bitrix24: boshqa hodisa (kontakt) — bitim yo`q', () => {
    const parsed = extractCrmWebhookEvents(
      'bitrix24',
      parseFormBody('event=ONCRMCONTACTUPDATE&data[FIELDS][ID]=5'),
    );
    expect(parsed.events).toEqual([]);
  });

  it('JSON tana ham qabul qilinadi', () => {
    const body = parseCrmWebhookBody(
      Buffer.from(
        JSON.stringify({
          leads: { add: [{ id: 11, status_id: 5, pipeline_id: 6 }] },
        }),
      ),
      'application/json',
    );
    expect(extractCrmWebhookEvents('amocrm', body!).events).toEqual([
      { deal_id: '11', event: 'add', stage_id: '5', pipeline_id: '6' },
    ]);
  });

  it('prototip ifloslanishi: __proto__ / constructor kalitlari tashlanadi', () => {
    const parsed = parseFormBody(
      '__proto__[polluted]=1&a[constructor][prototype][x]=2&ok=1',
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(parsed)).toEqual(['ok']);
  });

  it('bitim id raqam bo`lmasa — tashlanadi; bo`sh / buzuq tana — null', () => {
    expect(
      extractCrmWebhookEvents(
        'amocrm',
        parseFormBody('leads[status][0][id]=abc'),
      ).events,
    ).toEqual([]);
    expect(parseCrmWebhookBody(Buffer.from(''), null)).toBeNull();
    expect(
      parseCrmWebhookBody(Buffer.from('{oops'), 'application/json'),
    ).toBeNull();
  });
});
