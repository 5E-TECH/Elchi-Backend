import { createHash } from 'crypto';
import { RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { IntegrationServiceService } from './integration-service.service';
import { PARTNER_KIND_STATUS_MAP_SQL } from '../../../migrations/1716000000265-PartnerKindStatusMap';
import { PARTNER_MARKET_REF_SELLER_NAME_SQL } from '../../../migrations/1716000000266-PartnerMarketRefSellerName';

/**
 * Integratsiyalar qayta dizayni, 3-bosqich (2026-12-03) — «Biz yetkazamiz» va
 * «Marketplace'lar»: hamkor turi, avto webhook sekreti, ikki tomonlama status
 * lug'ati, «Hisob-kitob» balansi, sotuvchilar ro'yxati va «Yangi market
 * yaratish». Prototip orqali (og'ir konstruktorsiz).
 */
type Row = Record<string, any>;

const aesKey = createHash('sha256').update('x'.repeat(40)).digest();

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- prototip soxtasi
function baseSvc(): any {
  const svc: any = Object.create(IntegrationServiceService.prototype);
  svc.primaryKey = aesKey;
  svc.previousKey = null;
  svc.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  svc.activityLog = { log: jest.fn(() => Promise.resolve(undefined)) };
  svc.assertOutboundUrlSafe = jest.fn(() => Promise.resolve());
  svc.processPendingPartnerWebhooks = jest.fn(() => Promise.resolve({}));
  return svc;
}

async function rpcError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Row;
  }
  throw new Error('RpcException kutilgandi');
}

describe('migratsiyalar 265/266 — niyat', () => {
  const sql = PARTNER_KIND_STATUS_MAP_SQL.replace(/\s+/g, ' ');

  it('kind: NOT NULL, sukut delivery_service, CHECK ikki qiymat', () => {
    expect(sql).toContain(
      `ADD COLUMN "kind" varchar NOT NULL DEFAULT 'delivery_service'`,
    );
    expect(sql).toContain(
      `CHECK ("kind" IN ('delivery_service', 'marketplace'))`,
    );
  });

  it('evristika: faqat nomida «marketplace» bor hamkor, faqat ustun yangi qo‘shilganda', () => {
    expect(sql).toContain(
      `SET "kind" = 'marketplace' WHERE "name" ILIKE '%marketplace%'`,
    );
    // UPDATE ustun mavjudligini tekshiradigan blok ICHIDA — qayta yurgizish
    // admin qo'ygan turni bosib ketmaydi.
    const guard = sql.indexOf(`column_name = 'kind'`);
    const update = sql.indexOf(`SET "kind" = 'marketplace'`);
    const endIf = sql.indexOf('END IF', guard);
    expect(guard).toBeGreaterThan(0);
    expect(update).toBeGreaterThan(guard);
    expect(update).toBeLessThan(endIf);
  });

  it('status_map: jsonb NULL; jadval yo‘q muhitda o‘tkaziladi', () => {
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "status_map" jsonb NULL');
    expect(sql).toContain(`to_regclass('"integration_schema"."partners"')`);
  });

  it('seller_name: partner_market_refs ga NULL ustun', () => {
    const s = PARTNER_MARKET_REF_SELLER_NAME_SQL.replace(/\s+/g, ' ');
    expect(s).toContain('ADD COLUMN IF NOT EXISTS "seller_name" varchar NULL');
  });
});

describe('hamkor turi — create / update / list', () => {
  it('list ?kind=marketplace → where ga tushadi; berilmasa filtr yo‘q', async () => {
    const svc = baseSvc();
    const find = jest.fn(() => Promise.resolve([]));
    svc.partnerRepo = { find };

    await svc.listPartners({ kind: 'marketplace' });
    await svc.listPartners();
    await svc.listPartners({ kind: null });

    expect(find.mock.calls[0][0].where).toEqual({
      isDeleted: false,
      kind: 'marketplace',
    });
    expect(find.mock.calls[0][0].select.kind).toBe(true);
    expect(find.mock.calls[1][0].where).toEqual({ isDeleted: false });
    expect(find.mock.calls[2][0].where).toEqual({ isDeleted: false });
  });

  it("list noma'lum kind → 400", async () => {
    const svc = baseSvc();
    svc.partnerRepo = { find: jest.fn() };
    expect(await rpcError(svc.listPartners({ kind: 'carrier' }))).toEqual(
      expect.objectContaining({ statusCode: 400 }),
    );
    expect(svc.partnerRepo.find).not.toHaveBeenCalled();
  });

  it('update kind → saqlanadi va javobda qaytadi; noma’lum → 400', async () => {
    const svc = baseSvc();
    const partner: Row = { id: '3', name: 'EM', kind: 'delivery_service' };
    svc.partnerRepo = {
      findOne: jest.fn(() => Promise.resolve(partner)),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.partnerWebhookOutboxRepo = { find: jest.fn(() => Promise.resolve([])) };

    const res: any = await svc.updatePartner('3', { kind: 'marketplace' });
    expect(res.data.kind).toBe('marketplace');
    expect(partner.kind).toBe('marketplace');

    expect(await rpcError(svc.updatePartner('3', { kind: 'courier' }))).toEqual(
      expect.objectContaining({ statusCode: 400 }),
    );
  });
});

describe('avto webhook sekreti (create)', () => {
  function createSvc() {
    const svc = baseSvc();
    const created: Row[] = [];
    svc.partnerRepo = {
      create: jest.fn((x: Row) => {
        created.push(x);
        return x;
      }),
      save: jest.fn((x: Row) => Promise.resolve({ id: '11', ...x })),
    };
    return { svc, created };
  }

  it('sekret berilmasa → whsec_ yaratiladi, javobda BIR MARTA, bazada shifrlangan', async () => {
    const { svc, created } = createSvc();
    const res: any = await svc.createPartner({
      name: 'Beepost',
      kind: 'delivery_service',
      webhook_url: 'https://api.beepost.uz/elchi/webhook',
      requester: { id: '1', roles: ['superadmin'] },
    });

    expect(res.statusCode).toBe(201);
    expect(res.data.kind).toBe('delivery_service');
    expect(res.data.webhook_secret_generated).toBe(true);
    const secret = res.data.webhook_secret as string;
    expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);

    // Bazada ochiq emas — AES, va aynan shu sekretga ochiladi.
    expect(created[0].webhook_secret).toMatch(/^enc:/);
    expect(created[0].webhook_secret).not.toContain(secret);
    expect(svc.decryptCredential(created[0].webhook_secret)).toBe(secret);

    // Audit logda sekret YO'Q, faqat bayroq.
    const logged = JSON.stringify(svc.activityLog.log.mock.calls[0][0]);
    expect(logged).not.toContain(secret);
    expect(logged).toContain('webhook_secret_generated');

    // Har yaratishda yangi.
    const again: any = await svc.createPartner({ name: 'B2' });
    expect(again.data.webhook_secret).not.toBe(secret);
  });

  it('qo‘lda berilgan sekret avvalgidek ishlaydi va javobda takrorlanmaydi', async () => {
    const { svc, created } = createSvc();
    const res: any = await svc.createPartner({
      name: 'Elchi Marketplace',
      kind: 'marketplace',
      webhook_url: 'https://mp.example.uz/webhooks/elchi',
      webhook_secret: 'my-own-secret',
    });

    expect(res.data.kind).toBe('marketplace');
    expect(res.data.webhook_secret_generated).toBe(false);
    expect(res.data).not.toHaveProperty('webhook_secret');
    expect(svc.decryptCredential(created[0].webhook_secret)).toBe(
      'my-own-secret',
    );
    expect(created[0].kind).toBe('marketplace');
  });

  it('kind berilmasa → delivery_service; noma’lum → 400 (saqlanmaydi)', async () => {
    const { svc, created } = createSvc();
    await svc.createPartner({ name: 'X' });
    expect(created[0].kind).toBe('delivery_service');

    expect(
      await rpcError(svc.createPartner({ name: 'Y', kind: 'bank' })),
    ).toEqual(expect.objectContaining({ statusCode: 400 }));
    expect(created).toHaveLength(1);
  });
});

describe("status lug'ati — admin (GET / PATCH)", () => {
  function editSvc(partner: Row) {
    const svc = baseSvc();
    svc.partnerRepo = {
      findOne: jest.fn(() => Promise.resolve(partner)),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.partnerWebhookOutboxRepo = { find: jest.fn(() => Promise.resolve([])) };
    return svc;
  }

  it('PATCH status_map → normallashtirilgan holda saqlanadi', async () => {
    const partner: Row = { id: '3', name: 'EM', status_map: null };
    const svc = editSvc(partner);

    const res: any = await svc.updatePartner('3', {
      status_map: { sold: 5, on_the_road: '2', cancelled: '' },
    });

    expect(partner.status_map).toEqual({ sold: '5', 'on the road': '2' });
    expect(res.data.status_map).toEqual({ sold: '5', 'on the road': '2' });
    expect(svc.partnerRepo.save).toHaveBeenCalled();
  });

  it("noma'lum kalit / takroriy qiymat → 400, hech narsa saqlanmaydi", async () => {
    const partner: Row = { id: '3', name: 'EM', status_map: { sold: '5' } };
    const svc = editSvc(partner);

    for (const status_map of [
      { delivered: '1' },
      { sold: '5', paid: '5' },
      { sold: 'x'.repeat(65) },
    ]) {
      expect(await rpcError(svc.updatePartner('3', { status_map }))).toEqual(
        expect.objectContaining({ statusCode: 400 }),
      );
    }
    expect(svc.partnerRepo.save).not.toHaveBeenCalled();
    expect(partner.status_map).toEqual({ sold: '5' });
  });

  it("null / {} → lug'at o'chadi (bugungi xatti-harakat)", async () => {
    for (const status_map of [null, {}]) {
      const partner: Row = { id: '3', name: 'EM', status_map: { sold: '5' } };
      const svc = editSvc(partner);
      const res: any = await svc.updatePartner('3', { status_map });
      expect(partner.status_map).toBeNull();
      expect(res.data.status_map).toEqual({});
    }
  });

  it('GET :id → sirlarsiz, lug‘at + katalog', async () => {
    const svc = baseSvc();
    svc.partnerRepo = {
      findOne: jest.fn(() =>
        Promise.resolve({
          id: '3',
          name: 'Elchi Marketplace',
          kind: 'marketplace',
          api_key_hash: 'HASH',
          webhook_url: 'https://mp.example.uz/h',
          webhook_secret: 'enc:SECRET',
          sandbox_webhook_secret: null,
          sandbox_enabled: false,
          ip_allowlist: null,
          is_active: true,
          status_map: { sold: '5' },
          createdAt: new Date('2026-10-02T00:00:00Z'),
        }),
      ),
    };

    const res: any = await svc.getPartner('3');
    expect(res.statusCode).toBe(200);
    expect(res.data).toEqual(
      expect.objectContaining({
        id: '3',
        kind: 'marketplace',
        has_webhook_secret: true,
        has_sandbox_secret: false,
        status_map: { sold: '5' },
      }),
    );
    // 11 — 2026-12-09 dan `closed` ham webhook bo'lib ketadi (markByProvider).
    expect(res.data.status_map_catalog).toHaveLength(11);
    const json = JSON.stringify(res.data);
    expect(json).not.toContain('HASH');
    expect(json).not.toContain('enc:SECRET');

    svc.partnerRepo.findOne = jest.fn(() => Promise.resolve(null));
    expect(await rpcError(svc.getPartner('404'))).toEqual(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(await rpcError(svc.getPartner('abc'))).toEqual(
      expect.objectContaining({ statusCode: 404 }),
    );
  });
});

describe("status lug'ati — chiquvchi webhook (partner_status)", () => {
  function enqueueSvc(partnerFindOne: jest.Mock) {
    const svc = baseSvc();
    const saved: Row[] = [];
    svc.partnerShipmentRefRepo = {
      findOne: jest.fn(() =>
        Promise.resolve({
          partner_id: '7',
          external_order_id: 'ord-9',
          order_id: '900',
        }),
      ),
    };
    svc.partnerRepo = { findOne: partnerFindOne };
    svc.partnerWebhookOutboxRepo = {
      create: jest.fn((x: Row) => x),
      save: jest.fn((x: Row) => {
        saved.push(x);
        return Promise.resolve({ id: '1', ...x });
      }),
    };
    return { svc, saved };
  }
  const sold = {
    order_id: '900',
    new_status: 'sold',
    cod_collected: 0,
    total_price: 100,
  };

  it("lug'atda yozuv bor → partner_status qo'shiladi, status O'ZGARMAYDI", async () => {
    const { svc, saved } = enqueueSvc(
      jest.fn(() => Promise.resolve({ id: '7', status_map: { sold: '5' } })),
    );
    await svc.enqueuePartnerWebhook(sold);

    const payload = saved[0].payload;
    expect(payload.status).toBe('sold');
    expect(payload.partner_status).toBe('5');
    // `status` dan keyin turadi (o'qish oson) va dedup kaliti bizning kod.
    const keys = Object.keys(payload);
    expect(keys.indexOf('partner_status')).toBe(keys.indexOf('status') + 1);
    expect(saved[0].new_status).toBe('sold');
  });

  it("lug'atda shu status yo'q / lug'at yo'q → partner_status YO'Q (tana avvalgidek)", async () => {
    for (const status_map of [{ cancelled: '7' }, null, undefined, {}]) {
      const { svc, saved } = enqueueSvc(
        jest.fn(() => Promise.resolve({ id: '7', status_map })),
      );
      await svc.enqueuePartnerWebhook(sold);
      expect(saved[0].payload).not.toHaveProperty('partner_status');
      expect(saved[0].payload.status).toBe('sold');
    }
  });

  it("lug'atni o'qib bo'lmasa — hodisa baribir navbatga tushadi (fail-soft)", async () => {
    const { svc, saved } = enqueueSvc(
      jest.fn(() => Promise.reject(new Error('db down'))),
    );
    const res: any = await svc.enqueuePartnerWebhook(sold);
    expect(res.statusCode).toBe(201);
    expect(saved[0].payload).not.toHaveProperty('partner_status');
    expect(svc.logger.warn).toHaveBeenCalled();
  });
});

describe('«Hisob-kitob» — getPartnerBalance', () => {
  const refs = [
    {
      id: '2',
      partner_id: '7',
      external_seller_id: 'seller_1182',
      seller_name: 'Moda House',
      elchi_market_id: '500',
    },
    {
      id: '1',
      partner_id: '7',
      external_seller_id: 'seller_1203',
      seller_name: null,
      elchi_market_id: '501',
    },
  ];

  function balanceSvc(opts: {
    financeDown?: boolean;
    balances?: Record<string, number>;
    payments?: Row[];
  }) {
    const svc = baseSvc();
    svc.partnerRepo = {
      findOne: jest.fn(() => Promise.resolve({ id: '7' })),
    };
    svc.partnerMarketRefRepo = { find: jest.fn(() => Promise.resolve(refs)) };
    svc.identityClient = {
      send: jest.fn(() =>
        of({
          data: [
            { id: '500', name: 'Moda House (EM)' },
            { id: '501', name: 'Texno Plus (EM)' },
          ],
        }),
      ),
    };
    svc.financeClient = {
      send: jest.fn((_p: Row, payload: { market_ids: string[] }) =>
        opts.financeDown
          ? throwError(() => new Error('finance down'))
          : of({
              data: {
                items: payload.market_ids.map((id) => ({
                  market_id: id,
                  balance: opts.balances?.[id] ?? 0,
                })),
              },
            }),
      ),
    };
    svc.partnerWebhookOutboxRepo = {
      find: jest.fn(() => Promise.resolve(opts.payments ?? [])),
    };
    return svc;
  }

  it('market balanslari yig‘iladi: musbat = biz qarzdor, manfiy = ular qarzdor', async () => {
    const svc = balanceSvc({
      balances: { '500': 3_400_000.5, '501': -200_000 },
      payments: [
        {
          payload: {
            market_id: '500',
            paid_at: 1_789_203_601_000,
            amount: 1_250_000,
          },
          createdAt: new Date(),
        },
        {
          payload: { market_id: '500', paid_at: 1_780_000_000_000, amount: 10 },
          createdAt: new Date(),
        },
      ],
    });

    const res: any = await svc.getPartnerBalance('7');

    expect(svc.financeClient.send).toHaveBeenCalledWith(
      { cmd: 'finance.cashbox.market_balances' },
      { market_ids: ['500', '501'] },
    );
    expect(res.data.finance_available).toBe(true);
    expect(res.data.totals).toEqual({
      markets: 2,
      we_owe: 3_400_000.5,
      they_owe: 200_000,
      net: 3_200_000.5,
      last_payment_at: new Date(1_789_203_601_000).toISOString(),
    });
    expect(res.data.markets[0]).toEqual({
      ref_id: '2',
      external_seller_id: 'seller_1182',
      seller_name: 'Moda House',
      elchi_market_id: '500',
      market_name: 'Moda House (EM)',
      balance: 3_400_000.5,
      we_owe: 3_400_000.5,
      they_owe: 0,
      last_payment_at: new Date(1_789_203_601_000).toISOString(),
      last_payment_amount: 1_250_000,
    });
    expect(res.data.markets[1]).toEqual(
      expect.objectContaining({
        elchi_market_id: '501',
        balance: -200_000,
        we_owe: 0,
        they_owe: 200_000,
        last_payment_at: null,
        last_payment_amount: null,
      }),
    );
    // To'lovlar faqat shu hamkorning settlement.payment qatorlaridan.
    expect(svc.partnerWebhookOutboxRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          partner_id: '7',
          event_type: 'settlement.payment',
        }),
      }),
    );
  });

  it('finance javob bermasa — marketlar qaytadi, balance null, bayroq false', async () => {
    const svc = balanceSvc({ financeDown: true });

    const res: any = await svc.getPartnerBalance('7');

    expect(res.statusCode).toBe(200);
    expect(res.data.finance_available).toBe(false);
    expect(res.data.totals).toEqual(
      expect.objectContaining({
        markets: 2,
        we_owe: null,
        they_owe: null,
        net: null,
      }),
    );
    expect(res.data.markets.map((m: Row) => m.balance)).toEqual([null, null]);
    expect(res.data.markets[0].market_name).toBe('Moda House (EM)');
  });

  it('marketi yo‘q hamkor → bo‘sh, finance chaqirilmaydi; hamkor yo‘q → 404', async () => {
    const svc = balanceSvc({});
    svc.partnerMarketRefRepo.find = jest.fn(() => Promise.resolve([]));
    const res: any = await svc.getPartnerBalance('7');
    expect(res.data.markets).toEqual([]);
    expect(res.data.totals.we_owe).toBe(0);
    expect(svc.financeClient.send).not.toHaveBeenCalled();

    svc.partnerRepo.findOne = jest.fn(() => Promise.resolve(null));
    expect(await rpcError(svc.getPartnerBalance('9'))).toEqual(
      expect.objectContaining({ statusCode: 404 }),
    );
  });
});

describe('sotuvchilar — market_status va «Yangi market yaratish»', () => {
  function linkSvc(existing: Row | null, identityDown = false) {
    const svc = baseSvc();
    const saved: Row[] = [];
    svc.partnerRepo = {
      findOne: jest.fn(() => Promise.resolve({ id: '7' })),
    };
    svc.partnerMarketRefRepo = {
      find: jest.fn(() =>
        Promise.resolve([
          {
            id: '1',
            external_seller_id: 'seller_1240',
            seller_name: 'Uy jihozlari',
            elchi_market_id: '500',
            createdAt: new Date(0),
          },
        ]),
      ),
      findOne: jest.fn(({ where }: { where: Row }) => {
        if (saved.length && where.isDeleted === false) {
          return Promise.resolve({ id: '55', ...saved[0] });
        }
        return Promise.resolve(existing);
      }),
      create: jest.fn((x: Row) => x),
      save: jest.fn((x: Row) => {
        saved.push(x);
        return Promise.resolve({ id: '55', ...x });
      }),
    };
    svc.identityClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (identityDown) return throwError(() => new Error('down'));
        if (pattern.cmd === 'identity.market.find_by_ids') {
          return of({ data: [] });
        }
        return of({ data: { id: 900 } });
      }),
    };
    return { svc, saved };
  }

  it('identity javob bermasa — market_status unknown; seller_name qaytadi', async () => {
    const { svc } = linkSvc(null, true);
    const res: any = await svc.listPartnerMarkets('7');
    expect(res.data[0]).toEqual(
      expect.objectContaining({
        seller_name: 'Uy jihozlari',
        market_status: 'unknown',
        market_name: null,
      }),
    );
  });

  it('mode=create → yangi market (provision yo‘li), ref + seller_name, 201', async () => {
    const { svc, saved } = linkSvc(null);
    const res: any = await svc.linkPartnerMarket({
      partner_id: '7',
      mode: 'create',
      external_seller_id: 'seller_1240',
      name: 'Uy jihozlari (EM)',
      phone: '+998903001212',
      tariff_home: 25000,
      requester: { id: '1', roles: ['admin'] },
    });

    expect(res.statusCode).toBe(201);
    expect(res.data).toEqual({
      ref_id: '55',
      external_seller_id: 'seller_1240',
      seller_name: 'Uy jihozlari (EM)',
      elchi_market_id: '900',
      tariff_home: 25000,
      tariff_center: 0,
      created_market: true,
    });
    expect(saved[0]).toEqual(
      expect.objectContaining({
        partner_id: '7',
        external_seller_id: 'seller_1240',
        elchi_market_id: '900',
        seller_name: 'Uy jihozlari (EM)',
      }),
    );
    expect(svc.identityClient.send).toHaveBeenCalledWith(
      { cmd: 'identity.market.create' },
      expect.objectContaining({
        dto: expect.objectContaining({
          name: 'Uy jihozlari (EM)',
          tariff_home: 25000,
          // Berilmagan tarif identity'ga bo'sh ketadi — u eng kam narxni qo'yadi.
          tariff_center: undefined,
        }),
      }),
    );
  });

  it('mode=create: faol sotuvchi → 409 SELLER_TAKEN; yopilgan → 409 SELLER_DETACHED (+eski market)', async () => {
    const dto = {
      partner_id: '7',
      mode: 'create',
      external_seller_id: 'seller_1240',
      name: 'X',
      phone: '+998903001212',
    };
    const active = linkSvc({
      id: '1',
      isDeleted: false,
      elchi_market_id: '500',
    });
    expect(await rpcError(active.svc.linkPartnerMarket(dto))).toEqual(
      expect.objectContaining({
        statusCode: 409,
        code: 'PARTNER_SELLER_TAKEN',
      }),
    );

    const detached = linkSvc({
      id: '1',
      isDeleted: true,
      elchi_market_id: '500',
    });
    expect(await rpcError(detached.svc.linkPartnerMarket(dto))).toEqual(
      expect.objectContaining({
        statusCode: 409,
        code: 'PARTNER_SELLER_DETACHED',
        elchi_market_id: '500',
      }),
    );
    expect(detached.svc.identityClient.send).not.toHaveBeenCalled();
  });

  it('mode=create: nom/telefon yo‘q, elchi_market_id berilgan, manfiy tarif → 400; noma’lum mode → 400', async () => {
    const { svc } = linkSvc(null);
    const base = {
      partner_id: '7',
      mode: 'create',
      external_seller_id: 's',
      name: 'X',
      phone: '+998903001212',
    };
    for (const over of [
      { name: '' },
      { phone: undefined },
      { elchi_market_id: '500' },
      { tariff_home: -1 },
      { mode: 'merge' },
    ]) {
      expect(
        await rpcError(svc.linkPartnerMarket({ ...base, ...over })),
      ).toEqual(expect.objectContaining({ statusCode: 400 }));
    }
    expect(svc.identityClient.send).not.toHaveBeenCalled();
  });
});
