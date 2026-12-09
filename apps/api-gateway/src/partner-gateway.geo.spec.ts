import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { of } from 'rxjs';
import { PartnerGatewayController } from './partner-gateway.controller';

function makeController(
  logisticsSend: jest.Mock,
  identitySend: jest.Mock,
  integrationSend: jest.Mock = jest.fn(),
) {
  return new PartnerGatewayController(
    { send: logisticsSend } as unknown as ClientProxy,
    { send: identitySend } as unknown as ClientProxy,
    { send: integrationSend } as unknown as ClientProxy,
  );
}

/**
 * ⚠️ QOBIQ BIRXILLASHTIRILDI (2026-09-12): geo marshrutlari ham endi
 * `{ statusCode, message, data }` qaytaradi. Ilgari ular XOM massiv
 * qaytarardi, `shipments`/`markets` esa qobiqli — bitta API ikki xil
 * shaklda gaplashardi.
 */
describe('PartnerGatewayController — geo passthrough (C1.4)', () => {
  // QAROR O'ZGARDI (G1): avval `sato_code` ATAYLAB qirqilardi ("ortiqcha maydon
  // sizmasin"). Amalda bu teskari natija berdi — hamkor Elchi hududlarini o'z
  // hududlariga moslashtira olmay, 200+ tumanni QO'LDA moslashga majbur bo'ladi.
  // SOATO — davlat klassifikatori (maxfiy emas) va aynan shu maydon ikki tomon
  // orasidagi tabiiy kalit. Shu bois endi qaytariladi.
  it('TC1: regions -> [{id,name,sato_code}] (SOATO moslash uchun)', async () => {
    const logistics = jest.fn(() =>
      of({
        data: [
          { id: 1, name: 'Toshkent', sato_code: '17' },
          { id: 2, name: 'Andijon', sato_code: '03' },
        ],
      }),
    );
    const ctrl = makeController(logistics, jest.fn());

    const { data: regions } = await ctrl.getRegions();

    expect(logistics).toHaveBeenCalledWith(
      { cmd: 'logistics.region.find_all' },
      {},
    );
    expect(regions.length).toBeGreaterThan(0);
    expect(regions[0]).toEqual({ id: '1', name: 'Toshkent', sato_code: '17' });
    // Kontrakt qat'iy: aynan shu uch maydon — boshqa hech narsa sizmaydi
    expect(Object.keys(regions[0])).toEqual(['id', 'name', 'sato_code']);
  });

  it('TC1b: regions -> sato_code yo‘q bo‘lsa null (undefined sizmaydi)', async () => {
    const logistics = jest.fn(() => of({ data: [{ id: 9, name: 'Yangi' }] }));
    const ctrl = makeController(logistics, jest.fn());

    const { data: regions } = await ctrl.getRegions();

    expect(regions[0]).toEqual({ id: '9', name: 'Yangi', sato_code: null });
  });

  /**
   * E4 (Rizo qop auditi, 2026-12-09): o'chirilgan qator hamkorga BERILMAYDI —
   * bir SOATO kodi faol va o'chirilgan tumanda bo'lsa, hamkor o'chirilganiga
   * moslanib qolmasin.
   */
  it('⭐ E4: regions — o`chirilgan viloyat qaytarilmaydi', async () => {
    const logistics = jest.fn(() =>
      of({
        data: [
          { id: 1, name: 'Toshkent', sato_code: '17', isDeleted: false },
          { id: 5, name: 'Eski Toshkent', sato_code: '17', isDeleted: true },
          { id: 2, name: 'Andijon', sato_code: '03' },
        ],
      }),
    );
    const ctrl = makeController(logistics, jest.fn());

    const { data: regions } = await ctrl.getRegions();

    expect(regions.map((r) => r.id)).toEqual(['1', '2']);
    expect(Object.keys(regions[0])).toEqual(['id', 'name', 'sato_code']);
  });

  it('⭐ E4: districts — o`chirilgan tuman (takroriy SOATO) qaytarilmaydi', async () => {
    const logistics = jest.fn(() =>
      of({
        data: [
          {
            id: 187,
            name: 'Bektemir (eski)',
            region_id: 1,
            sato_code: '1726262',
            isDeleted: true,
          },
          {
            id: 188,
            name: 'Bektemir',
            region_id: 1,
            sato_code: '1726262',
            isDeleted: false,
          },
        ],
      }),
    );
    const ctrl = makeController(logistics, jest.fn());

    const { data: districts } = await ctrl.getDistricts('1');

    expect(districts).toEqual([
      { id: '188', name: 'Bektemir', region_id: '1', sato_code: '1726262' },
    ]);
  });

  it('TC2: districts?region_id -> region_id filtri bilan uzatiladi', async () => {
    const logistics = jest.fn(() =>
      of({ data: [{ id: 10, name: 'Chilonzor', region_id: 5 }] }),
    );
    const ctrl = makeController(logistics, jest.fn());

    const { data: districts } = await ctrl.getDistricts('5');

    expect(logistics).toHaveBeenCalledWith(
      { cmd: 'logistics.district.find_all' },
      { region_id: '5' },
    );
    expect(districts[0]).toEqual({
      id: '10',
      name: 'Chilonzor',
      region_id: '5',
      // G1: SOATO kodi yo'q edi -> null (hamkor qo'lda moslashi kerakligi signali)
      sato_code: null,
    });
  });

  it('TC2b: districts -> sato_code qaytariladi (hamkor avtomatik moslashi uchun)', async () => {
    const logistics = jest.fn(() =>
      of({
        data: [
          { id: 10, name: 'Chilonzor', region_id: 5, sato_code: '1726269' },
        ],
      }),
    );
    const ctrl = makeController(logistics, jest.fn());

    const { data: districts } = await ctrl.getDistricts('5');

    expect(districts[0]).toEqual({
      id: '10',
      name: 'Chilonzor',
      region_id: '5',
      sato_code: '1726269',
    });
    expect(Object.keys(districts[0])).toEqual([
      'id',
      'name',
      'region_id',
      'sato_code',
    ]);
  });

  // fix3 RBAC-13: market shu hamkor tomonidan ochilgan bo'lishi shart
  // (`mp<partner_id>_<external_seller_id>` username).
  const partnerReq = { partner: { id: '7', name: 'Acme' } };

  it('TC3: tariff -> where_deliver bo‘yicha market summasi qaytadi', async () => {
    const identity = jest.fn(() =>
      of({
        data: [
          {
            id: 77,
            username: 'mp7_shop1',
            tariff_home: 15000,
            tariff_center: 10000,
          },
        ],
      }),
    );
    const ctrl = makeController(jest.fn(), identity);

    const center = await ctrl.getTariff('77', 'center', partnerReq);
    expect(identity).toHaveBeenCalledWith(
      { cmd: 'identity.market.find_by_ids' },
      { ids: ['77'] },
    );
    // 6tGZzupr: eski maydonlar AYNI; o'lchovsiz so'rov — `estimated: true`.
    expect(center.data).toEqual({
      elchi_market_id: '77',
      where_deliver: 'center',
      market_tariff: 10000,
      tariff_source: 'profile',
      estimated: true,
      quote: null,
    });

    const address = await makeController(jest.fn(), identity).getTariff(
      '77',
      'address',
      partnerReq,
    );
    expect(address.data.market_tariff).toBe(15000);
  });

  it('tariff: BOSHQA hamkor yoki ichki Elchi marketi -> 404 (RBAC-13)', async () => {
    const identity = jest.fn(() =>
      of({
        data: [
          {
            id: 78,
            username: 'yandex_market',
            tariff_home: 15000,
            tariff_center: 10000,
          },
        ],
      }),
    );
    await expect(
      makeController(jest.fn(), identity).getTariff('78', 'center', partnerReq),
    ).rejects.toBeInstanceOf(NotFoundException);

    // mp70_* — 70-hamkorniki; 7-hamkor uni ko'rmaydi (prefiks `_` bilan).
    const otherPartner = jest.fn(() =>
      of({ data: [{ id: 79, username: 'mp70_shop', tariff_home: 1 }] }),
    );
    await expect(
      makeController(jest.fn(), otherPartner).getTariff(
        '79',
        'center',
        partnerReq,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    // Hamkor aniqlanmasa — fail-closed.
    const own = jest.fn(() =>
      of({ data: [{ id: 77, username: 'mp7_shop1', tariff_home: 1 }] }),
    );
    await expect(
      makeController(jest.fn(), own).getTariff('77', 'center', undefined),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('tariff: elchi_market_id yo‘q -> 400', async () => {
    const ctrl = makeController(jest.fn(), jest.fn());
    await expect(ctrl.getTariff(undefined, 'center')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('tariff: market topilmadi -> 404', async () => {
    const identity = jest.fn(() => of({ data: [] }));
    const ctrl = makeController(jest.fn(), identity);
    await expect(ctrl.getTariff('999', 'center')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('PartnerGatewayController — POST /partner/markets (C1.5)', () => {
  it("req.partner.id va body integration-service'ga uzatiladi", async () => {
    const integration = jest.fn(() =>
      of({ statusCode: 201, data: { elchi_market_id: '500' } }),
    );
    const ctrl = makeController(jest.fn(), jest.fn(), integration);

    /**
     * ⚠️ `httpRes` — HTTP holat kodi TANADAGI `statusCode` ga moslanishini
     * tekshirish uchun. NestJS `@Post` uchun sukut bo'yicha 201 beradi, ya'ni
     * idempotent takror (tana 200) ham 201 bo'lib ketardi va marketplace
     * "yaratildi" bilan "allaqachon bor" ni HTTP darajasida ajratib
     * bo'lmasdi (lokal sinovda topildi).
     */
    const statuses: number[] = [];
    const httpRes: any = { status: (c: number) => statuses.push(c) };

    const res: any = await ctrl.provisionMarket(
      { partner: { id: '7', name: 'Acme' } },
      { external_seller_id: 'shop-9', name: 'Zamon', phone: '+998901234567' },
      httpRes,
    );

    // Tanada 201 -> HTTP ham 201.
    expect(statuses).toEqual([201]);

    expect(integration).toHaveBeenCalledWith(
      { cmd: 'integration.partner.provision_market' },
      {
        external_seller_id: 'shop-9',
        name: 'Zamon',
        phone: '+998901234567',
        partner_id: '7', // guarddagi req.partner.id — hamkor o'zgartira olmaydi
        requester: { id: 'partner:7' },
      },
    );
    expect(res.data.elchi_market_id).toBe('500');
  });
});

/**
 * HTTP KODI TANADAGI `statusCode` GA MOSLASHADI (lokal sinovda topilgan).
 *
 * Marketplace ularning HTTP mijozi ko'rgan kodga qaraydi. Har bir POST 201
 * qaytarsa, "yaratildi" va "allaqachon bor" HTTP darajasida ajralmaydi va
 * hujjatdagi kod jadvali yolg'on bo'ladi.
 */
describe('⭐ PartnerGateway — HTTP kodi tana bilan MOS', () => {
  const run = async (bodyStatus: unknown) => {
    const integration = jest.fn(() =>
      of({ statusCode: bodyStatus, data: { shipment_id: '900' } }),
    );
    const ctrl = makeController(jest.fn(), jest.fn(), integration);
    const statuses: number[] = [];
    const httpRes: any = { status: (c: number) => statuses.push(c) };
    const body: any = await ctrl.provisionShipment(
      { partner: { id: '7', name: 'Acme' } },
      { external_order_id: 'o-1' } as never,
      httpRes,
    );
    return { statuses, body };
  };

  it('⭐ YANGI posilka: tana 201 -> HTTP 201', async () => {
    const { statuses } = await run(201);
    expect(statuses).toEqual([201]);
  });

  it('⭐ IDEMPOTENT takror: tana 200 -> HTTP 200 (201 EMAS)', async () => {
    const { statuses } = await run(200);
    expect(statuses).toEqual([200]);
  });

  it('tana kodi yaroqsiz bo`lsa HTTP kodga TEGILMAYDI', async () => {
    /**
     * Ishonchsiz qiymat bilan `res.status()` chaqirish Express da xato
     * beradi. Shu bois faqat 2xx butun son qabul qilinadi.
     */
    for (const bad of [undefined, null, 'ok', 500, 0, 1.5]) {
      const { statuses } = await run(bad);
      expect(statuses).toEqual([]);
    }
  });

  it('javob tanasi O`ZGARMAYDI — faqat HTTP kodi qo`yiladi', async () => {
    const { body } = await run(200);
    expect(body).toMatchObject({
      statusCode: 200,
      data: { shipment_id: '900' },
    });
  });
});
