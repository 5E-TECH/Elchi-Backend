import {
  buildCrmConfigForStorage,
  CrmConfigError,
  crmInboundReady,
  crmProviderOf,
  crmResultPlanned,
  crmResultStage,
  normalizeAmoBaseUrl,
  normalizeBitrixWebhookUrl,
  sanitizeCrmConfig,
} from './crm-config';
import { constantTimeEquals, CrmSecretBox } from './crm-secret';
import type { StoredCrmConfig } from './crm.types';

const box = new CrmSecretBox('s'.repeat(40));
const AMO_TOKEN = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.long-lived-token';

describe('crm_config — tekshirish va shifrlash', () => {
  it('amoCRM manzili normallashtiriladi, begona domen rad etiladi', () => {
    expect(normalizeAmoBaseUrl('mebelsavdo.amocrm.ru')).toBe(
      'https://mebelsavdo.amocrm.ru',
    );
    expect(normalizeAmoBaseUrl('https://Shop.kommo.com/leads/pipeline')).toBe(
      'https://shop.kommo.com',
    );
    expect(() => normalizeAmoBaseUrl('https://evil.example.com')).toThrow(
      CrmConfigError,
    );
    expect(() => normalizeAmoBaseUrl('mebelsavdo.amocrm.ru.evil.com')).toThrow(
      CrmConfigError,
    );
  });

  it('Bitrix24 havolasi: usul nomi kesiladi, http va noto`g`ri yo`l rad etiladi', () => {
    expect(
      normalizeBitrixWebhookUrl(
        'https://Firma.bitrix24.uz/rest/1/abc123def456/profile.json',
      ),
    ).toEqual({
      webhook_url: 'https://firma.bitrix24.uz/rest/1/abc123def456/',
      base_url: 'https://firma.bitrix24.uz',
    });
    expect(() =>
      normalizeBitrixWebhookUrl(
        'http://firma.bitrix24.uz/rest/1/abc123def456/',
      ),
    ).toThrow(CrmConfigError);
    expect(() =>
      normalizeBitrixWebhookUrl('https://firma.bitrix24.uz/crm/deal/'),
    ).toThrow(CrmConfigError);
  });

  it('kalit va maxfiy havola kaliti shifrlanadi, javobda faqat has_*', () => {
    const cfg = buildCrmConfigForStorage(
      {
        provider: 'amocrm',
        base_url: 'mebelsavdo.amocrm.ru',
        token: AMO_TOKEN,
        pipeline_id: 7482913,
        create_stage_id: '61234502',
        field_map: { district: 'lead.cf.583921', items: 'products' },
        result_stage_map: { sold: '142', waiting: null },
      },
      null,
      box,
    );
    expect(cfg.token).toMatch(/^enc:/);
    expect(box.decrypt(cfg.token)).toBe(AMO_TOKEN);
    expect(cfg.inbound_token).toMatch(/^enc:/);
    expect(box.decrypt(cfg.inbound_token)!.length).toBeGreaterThanOrEqual(32);
    expect(cfg.pipeline_id).toBe('7482913');
    expect(cfg.add_note).toBe(true);
    expect(crmInboundReady(cfg)).toBe(true);

    const view = sanitizeCrmConfig(cfg)!;
    const json = JSON.stringify(view);
    expect(json).not.toContain('enc:');
    expect(json).not.toContain(AMO_TOKEN);
    expect(view).toMatchObject({
      provider: 'amocrm',
      has_token: true,
      has_inbound_token: true,
      webhook_installed: false,
      ready: true,
    });
  });

  it('tahrirlash: kalit berilmasa saqlanadi, xaritalar qismlab, null — o`chiradi', () => {
    const first = buildCrmConfigForStorage(
      {
        provider: 'amocrm',
        base_url: 'mebelsavdo.amocrm.ru',
        token: AMO_TOKEN,
        district_value_map: { Qibray: '45', Chilonzor: '12' },
        field_map: { address: 'lead.cf.1', comment: 'lead.cf.2' },
      },
      null,
      box,
    );
    const next = buildCrmConfigForStorage(
      {
        district_value_map: { Qibray: null, Yunusobod: 7 },
        field_map: { comment: '' },
        add_note: false,
      },
      first,
      box,
    );
    expect(next.token).toBe(first.token);
    expect(next.inbound_token).toBe(first.inbound_token);
    expect(next.district_value_map).toEqual({
      Chilonzor: '12',
      Yunusobod: '7',
    });
    expect(next.field_map).toEqual({ address: 'lead.cf.1' });
    expect(next.add_note).toBe(false);
  });

  it('«To`landi» (paid) natijasi va noma`lum maydon rad etiladi', () => {
    const base = {
      provider: 'amocrm',
      base_url: 'mebelsavdo.amocrm.ru',
      token: AMO_TOKEN,
    };
    expect(() =>
      buildCrmConfigForStorage(
        { ...base, result_stage_map: { paid: '142' } },
        null,
        box,
      ),
    ).toThrow(/paid/);
    expect(() =>
      buildCrmConfigForStorage(
        { ...base, field_map: { qr: 'lead.cf.1' } },
        null,
        box,
      ),
    ).toThrow(CrmConfigError);
    expect(() =>
      buildCrmConfigForStorage(
        { ...base, district_value_map: { Qibray: 'abc' } },
        null,
        box,
      ),
    ).toThrow(CrmConfigError);
    expect(() =>
      buildCrmConfigForStorage(
        { provider: 'amocrm', base_url: 'x.amocrm.ru' },
        null,
        box,
      ),
    ).toThrow(/kalit/);
  });

  it('Bitrix24: havola shifrlanadi, base_url — sirsiz portal; application_token', () => {
    const cfg = buildCrmConfigForStorage(
      {
        provider: 'bitrix24',
        webhook_url: 'https://firma.bitrix24.uz/rest/1/abc123def456/',
        category_id: 0,
        create_stage_id: 'PREPARATION',
        bitrix_application_token: 'k3y9app0token77',
      },
      null,
      box,
    );
    expect(cfg.base_url).toBe('https://firma.bitrix24.uz');
    expect(cfg.webhook_url).toMatch(/^enc:/);
    expect(cfg.category_id).toBe('0');
    expect(box.decrypt(cfg.bitrix_application_token)).toBe('k3y9app0token77');
    expect(JSON.stringify(sanitizeCrmConfig(cfg))).not.toContain(
      'abc123def456',
    );
  });

  it('rotate_inbound_token — yangi kalit, amoCRM webhook belgisi tozalanadi', () => {
    const first: StoredCrmConfig = {
      ...buildCrmConfigForStorage(
        { provider: 'amocrm', base_url: 'a.amocrm.ru', token: AMO_TOKEN },
        null,
        box,
      ),
      webhook_installed_at: '2026-12-01T00:00:00.000Z',
    };
    const next = buildCrmConfigForStorage(
      { rotate_inbound_token: true },
      first,
      box,
    );
    expect(box.decrypt(next.inbound_token)).not.toBe(
      box.decrypt(first.inbound_token),
    );
    expect(next.webhook_installed_at).toBeNull();
  });

  it('natija rejasi: bosqich yoki izoh; noma`lum hodisa — yo`q', () => {
    const cfg = {
      provider: 'amocrm',
      base_url: 'https://a.amocrm.ru',
      result_stage_map: { sold: '142', waiting: null },
      add_note: false,
    } as StoredCrmConfig;
    expect(crmResultStage(cfg, 'sold')).toBe('142');
    expect(crmResultPlanned(cfg, 'sold')).toBe(true);
    expect(crmResultPlanned(cfg, 'waiting')).toBe(false);
    expect(crmResultPlanned({ ...cfg, add_note: true }, 'waiting')).toBe(true);
    expect(crmResultPlanned({ ...cfg, add_note: true }, 'paid')).toBe(false);
    expect(crmProviderOf({ crm_config: cfg })).toBe('amocrm');
    expect(crmProviderOf({ crm_config: null })).toBeNull();
  });

  it('shifr formati asosiy servis bilan bir xil; doimiy vaqtli solishtirish', () => {
    // Rotatsiya va begona kalit chuqur tekshiruvi — `crm-secret.spec.ts`.
    const enc = box.encrypt(AMO_TOKEN)!;
    expect(enc).toMatch(/^enc:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(new CrmSecretBox('x'.repeat(40), 's'.repeat(40)).decrypt(enc)).toBe(
      AMO_TOKEN,
    );
    expect(new CrmSecretBox('x'.repeat(40)).decrypt('enc:zz')).toBeNull();
    expect(constantTimeEquals('abc', 'abc')).toBe(true);
    expect(constantTimeEquals('abc', 'abd')).toBe(false);
    expect(constantTimeEquals('abc', 'abcd')).toBe(false);
  });
});
