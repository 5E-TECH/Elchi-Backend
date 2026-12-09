import { createHash } from 'crypto';
import { RpcException } from '@nestjs/microservices';
import { IntegrationServiceService } from './integration-service.service';

/**
 * P0-3 (ega 2026-12-09, «(a) Rizo'ga chegara yo'q») — hamkor belgisi
 * `intake_cutoff_exempt`:
 *  • PATCH /admin/partners/:id bilan yoqiladi / o'chiriladi (faqat aniq
 *    boolean), audit jurnaliga yoziladi;
 *  • GET (bitta) va PATCH javobida qaytadi;
 *  • `integration.partner.intake_exempt_markets` — belgisi yoqilgan
 *    (o'chirilmagan) hamkorlarga bog'langan (o'chirilmagan) marketlar.
 */

type Partner = Record<string, unknown>;

function makeSvc(partner: Partner | null = null) {
  const partnerRepo = {
    findOne: jest.fn().mockResolvedValue(partner),
    find: jest.fn().mockResolvedValue([]),
    save: jest.fn((x: unknown) => Promise.resolve(x)),
  };
  const partnerMarketRefRepo = { find: jest.fn().mockResolvedValue([]) };
  const activityLog = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = Object.create(
    IntegrationServiceService.prototype,
  ) as IntegrationServiceService;
  Object.assign(svc, {
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
    partnerRepo,
    partnerMarketRefRepo,
    partnerWebhookOutboxRepo: {
      find: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 0 }),
    },
    activityLog,
    assertOutboundUrlSafe: jest.fn().mockResolvedValue(undefined),
    partnerParcelCounts: jest.fn().mockResolvedValue(null),
  });
  return { svc, partnerRepo, partnerMarketRefRepo, activityLog };
}

const RIZO = () => ({
  id: '7',
  name: 'Rizo',
  kind: 'delivery_service',
  webhook_url: null,
  webhook_secret: null,
  sandbox_enabled: false,
  intake_cutoff_exempt: false,
  is_active: true,
  isDeleted: false,
});

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('xato kutilgan edi');
};

describe('updatePartner — intake_cutoff_exempt', () => {
  it('⭐ yoqiladi: saqlanadi, javobda va auditda bor', async () => {
    const partner = RIZO();
    const m = makeSvc(partner);
    const res = (await m.svc.updatePartner(
      '7',
      { intake_cutoff_exempt: true },
      { id: '1', roles: ['superadmin'] },
    )) as { data: Record<string, unknown> };
    expect(partner.intake_cutoff_exempt).toBe(true);
    expect(m.partnerRepo.save).toHaveBeenCalledTimes(1);
    expect(res.data.intake_cutoff_exempt).toBe(true);
    const audit = m.activityLog.log.mock.calls[0][0] as {
      new_value: Record<string, unknown>;
    };
    expect(audit.new_value).toMatchObject({ intake_cutoff_exempt: true });
  });

  it('o`chiriladi', async () => {
    const partner = { ...RIZO(), intake_cutoff_exempt: true };
    const m = makeSvc(partner);
    const res = (await m.svc.updatePartner('7', {
      intake_cutoff_exempt: false,
    })) as { data: Record<string, unknown> };
    expect(partner.intake_cutoff_exempt).toBe(false);
    expect(res.data.intake_cutoff_exempt).toBe(false);
  });

  it('berilmasa — tegilmaydi', async () => {
    const partner = { ...RIZO(), intake_cutoff_exempt: true };
    const m = makeSvc(partner);
    await m.svc.updatePartner('7', { name: 'Rizo pochta' });
    expect(partner.intake_cutoff_exempt).toBe(true);
    const audit = m.activityLog.log.mock.calls[0][0] as {
      new_value: Record<string, unknown>;
    };
    expect(audit.new_value).not.toHaveProperty('intake_cutoff_exempt');
  });

  it.each(['false', 'true', 1, 0, null])(
    'boolean bo`lmagan qiymat (%p) — 400, saqlanmaydi',
    async (value) => {
      const partner = RIZO();
      const m = makeSvc(partner);
      const body = await errorOf(
        m.svc.updatePartner('7', { intake_cutoff_exempt: value as never }),
      );
      expect(body.statusCode).toBe(400);
      expect(partner.intake_cutoff_exempt).toBe(false);
      expect(m.partnerRepo.save).not.toHaveBeenCalled();
    },
  );
});

describe('getPartner — intake_cutoff_exempt', () => {
  it('qaytadi (sukut false)', async () => {
    const m = makeSvc({
      ...RIZO(),
      intake_cutoff_exempt: undefined,
    });
    const res = (await m.svc.getPartner('7')) as {
      data: Record<string, unknown>;
    };
    expect(res.data.intake_cutoff_exempt).toBe(false);
  });

  it('yoqilgan — true', async () => {
    const m = makeSvc({
      ...RIZO(),
      intake_cutoff_exempt: true,
    });
    const res = (await m.svc.getPartner('7')) as {
      data: Record<string, unknown>;
    };
    expect(res.data.intake_cutoff_exempt).toBe(true);
  });
});

describe('listIntakeExemptMarketIds', () => {
  it('⭐ ozod hamkorlarning marketlari (takrorsiz)', async () => {
    const m = makeSvc();
    m.partnerRepo.find.mockResolvedValue([{ id: '7' }, { id: '9' }]);
    m.partnerMarketRefRepo.find.mockResolvedValue([
      { elchi_market_id: '500' },
      { elchi_market_id: '501' },
      { elchi_market_id: '500' },
    ]);
    const res = (await m.svc.listIntakeExemptMarketIds()) as {
      data: { market_ids: string[] };
    };
    expect(res.data.market_ids.sort()).toEqual(['500', '501']);
    expect(m.partnerRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isDeleted: false, intake_cutoff_exempt: true },
      }),
    );
    const refQuery = m.partnerMarketRefRepo.find.mock.calls[0][0] as {
      where: { isDeleted: boolean; partner_id: { _value: string[] } };
    };
    expect(refQuery.where.isDeleted).toBe(false);
    expect(refQuery.where.partner_id._value).toEqual(['7', '9']);
  });

  it('ozod hamkor yo`q — bo`sh ro`yxat, bog`lanishlar so`ralmaydi', async () => {
    const m = makeSvc();
    const res = (await m.svc.listIntakeExemptMarketIds()) as {
      data: { market_ids: string[] };
    };
    expect(res.data.market_ids).toEqual([]);
    expect(m.partnerMarketRefRepo.find).not.toHaveBeenCalled();
  });
});

describe('createPartner — intake_cutoff_exempt', () => {
  const makeCreateSvc = () => {
    const created: Array<Record<string, unknown>> = [];
    const partnerRepo = {
      create: jest.fn((x: Record<string, unknown>) => {
        created.push(x);
        return x;
      }),
      save: jest.fn((x: Record<string, unknown>) =>
        Promise.resolve({ id: '11', ...x }),
      ),
    };
    const activityLog = { log: jest.fn().mockResolvedValue(undefined) };
    const svc = Object.create(
      IntegrationServiceService.prototype,
    ) as IntegrationServiceService;
    Object.assign(svc, {
      partnerRepo,
      activityLog,
      primaryKey: createHash('sha256').update('x'.repeat(40)).digest(),
      previousKey: null,
      logger: { warn: jest.fn(), error: jest.fn() },
    });
    return { svc, created, activityLog };
  };

  it('berilmasa — false', async () => {
    const m = makeCreateSvc();
    await m.svc.createPartner({ name: 'Acme' });
    expect(m.created[0].intake_cutoff_exempt).toBe(false);
  });

  it('⭐ true — saqlanadi va auditda', async () => {
    const m = makeCreateSvc();
    await m.svc.createPartner({ name: 'Rizo', intake_cutoff_exempt: true });
    expect(m.created[0].intake_cutoff_exempt).toBe(true);
    const audit = m.activityLog.log.mock.calls[0][0] as {
      new_value: Record<string, unknown>;
    };
    expect(audit.new_value).toMatchObject({ intake_cutoff_exempt: true });
  });

  it('boolean emas — 400, yaratilmaydi', async () => {
    const m = makeCreateSvc();
    const body = await errorOf(
      m.svc.createPartner({
        name: 'Rizo',
        intake_cutoff_exempt: 'true' as never,
      }),
    );
    expect(body.statusCode).toBe(400);
    expect(m.created).toHaveLength(0);
  });
});
