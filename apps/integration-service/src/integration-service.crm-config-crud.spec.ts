import { createHash } from 'crypto';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { RpcException } from '@nestjs/microservices';
import {
  CreateIntegrationRequestDto,
  UpdateIntegrationRequestDto,
} from '../../api-gateway/src/dto/integration.swagger.dto';
import { IntegrationServiceService } from './integration-service.service';
import { CrmSecretBox } from './crm/crm-secret';

/**
 * `crm_config` — `POST/PATCH /integrations` orqali (ulash ustasining 1- va
 * 4-qadami). Sirlar shifrlanadi va javobda qaytmaydi; rol/toifa — source/crm;
 * manzil CRM sozlamasidan; tahrirda kalit berilmasa saqlanadi.
 */

type Row = Record<string, any>;
const SECRET = 'c'.repeat(40);
const TOKEN = 'eyJhbGciOi.long-lived-amo-token-0123456789';

function makeService(existing: Row | null = null) {
  const svc = Object.create(IntegrationServiceService.prototype) as Row;
  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  svc.primaryKey = createHash('sha256').update(SECRET).digest();
  svc.previousKey = null;
  svc.crmSecretBox = new CrmSecretBox(SECRET);
  const saved: Row[] = [];
  svc.integrationRepo = {
    findOne: jest.fn(({ where }: Row) =>
      Promise.resolve(where?.id && existing ? existing : null),
    ),
    create: jest.fn((row: Row) => row),
    save: jest.fn((row: Row) => {
      saved.push({ ...row });
      return Promise.resolve({ id: row.id ?? '42', ...row });
    }),
  };
  svc.activityLog = {
    log: jest.fn().mockResolvedValue(undefined),
    logChange: jest.fn().mockResolvedValue(undefined),
  };
  svc.assertOutboundUrlSafe = jest.fn().mockResolvedValue(undefined);
  svc.attachMarkets = jest.fn((rows: Row[]) => Promise.resolve(rows));
  return { svc, saved };
}

describe('crm_config — yaratish va tahrirlash', () => {
  it('⭐ yaratish: kalit shifrlanadi, rol/toifa source/crm, manzil CRM`dan, javobda sir yo`q', async () => {
    const { svc, saved } = makeService();
    const res = await svc.createIntegration({
      name: 'Mebel · amoCRM',
      is_active: false,
      crm_config: {
        provider: 'amocrm',
        base_url: 'mebelsavdo.amocrm.ru',
        token: TOKEN,
      },
    });
    const row = saved[0];
    expect(row).toMatchObject({
      role: 'source',
      category: 'crm',
      base_url: 'https://mebelsavdo.amocrm.ru',
      api_url: 'https://mebelsavdo.amocrm.ru',
    });
    expect(row.crm_config.token).toMatch(/^enc:/);
    expect(new CrmSecretBox(SECRET).decrypt(row.crm_config.token)).toBe(TOKEN);
    expect(row.crm_config.inbound_token).toMatch(/^enc:/);

    const body = JSON.stringify(res.data);
    expect(body).not.toContain(TOKEN);
    expect(body).not.toContain('enc:');
    expect(res.data.crm_config).toMatchObject({
      provider: 'amocrm',
      has_token: true,
      has_inbound_token: true,
      ready: false,
    });
  });

  it('noto`g`ri CRM sozlamasi — 400, hech narsa yozilmaydi', async () => {
    const { svc, saved } = makeService();
    await expect(
      svc.createIntegration({
        name: 'X',
        crm_config: {
          provider: 'amocrm',
          base_url: 'evil.example.com',
          token: TOKEN,
        },
      }),
    ).rejects.toBeInstanceOf(RpcException);
    expect(saved).toHaveLength(0);
  });

  it('tahrirlash: qismlab, kalit saqlanadi, XOM qiymat bazaga tushmaydi', async () => {
    const box = new CrmSecretBox(SECRET);
    const existing: Row = {
      id: '42',
      slug: 'mebel-amo',
      name: 'Mebel',
      role: 'source',
      category: 'crm',
      base_url: 'https://mebelsavdo.amocrm.ru',
      api_url: 'https://mebelsavdo.amocrm.ru',
      is_active: false,
      status: 'inactive',
      crm_config: {
        provider: 'amocrm',
        base_url: 'https://mebelsavdo.amocrm.ru',
        token: box.encrypt(TOKEN),
        inbound_token: box.encrypt('inbound-token-xyz-0123456789'),
        field_map: {},
        district_value_map: {},
        result_stage_map: {},
        add_note: true,
      },
    };
    const { svc, saved } = makeService(existing);
    const res = await svc.updateIntegration('42', {
      market_id: '7',
      is_active: true,
      crm_config: {
        pipeline_id: '7482913',
        create_stage_id: '61234502',
        field_map: { district: 'lead.cf.583921' },
        result_stage_map: { sold: '142', waiting: null },
      },
    });
    const row = saved[0];
    expect(row.crm_config.token).toBe(existing.crm_config.token);
    expect(row.crm_config.pipeline_id).toBe('7482913');
    expect(row.crm_config.field_map).toEqual({ district: 'lead.cf.583921' });
    expect(row.is_active).toBe(true);
    expect(res.data.crm_config).toMatchObject({ ready: true, has_token: true });
    expect(JSON.stringify(res.data)).not.toContain('enc:');
  });

  it('DTO: crm_config qabul qilinadi (whitelist), null — tozalash', async () => {
    const errorsFor = async (cls: any, payload: Row) =>
      (
        await validate(plainToInstance<object, Row>(cls, payload), {
          whitelist: true,
          forbidNonWhitelisted: true,
        })
      ).map((e) => e.property);
    expect(
      await errorsFor(CreateIntegrationRequestDto, {
        name: 'Mebel',
        crm_config: {
          provider: 'amocrm',
          base_url: 'a.amocrm.ru',
          token: TOKEN,
        },
      }),
    ).toEqual([]);
    expect(
      await errorsFor(UpdateIntegrationRequestDto, { crm_config: null }),
    ).toEqual([]);
  });
});
