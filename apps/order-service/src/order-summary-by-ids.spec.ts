import { OrderServiceService } from './order-service.service';

/** `order.summary_by_ids` (tokhPLMP): faqat jadvalga kerakli maydonlar, ≤100 id. */
describe('findSummariesByIds', () => {
  const setup = () => {
    const orderRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: '1001',
          status: 'waiting',
          total_price: '150000.00',
          customer_id: '5',
          market_id: '7',
          district_id: '101',
          region_id: '11',
          special_categories: ['fragile', 'liquid'],
        },
      ]),
    };
    const service = Object.create(
      OrderServiceService.prototype,
    ) as OrderServiceService;
    Object.assign(service, { orderRepo });
    jest
      .spyOn(service as any, 'enrichOrders')
      .mockImplementation((rows: any[]) =>
        Promise.resolve(
          rows.map((row) => ({
            ...row,
            order_number: '1001',
            market: {
              id: '7',
              name: 'Yandex',
              market_tg_token: 'MAXFIY',
              tariff_home: 30000,
            },
            customer: {
              id: '5',
              name: ' Ali ',
              phone_number: '+998901234567',
              district: { name: 'Chilonzor' },
            },
            region: { name: 'Toshkent' },
            district: { name: 'Chilonzor' },
          })),
        ),
      );
    return { service, orderRepo };
  };

  it('qisqa xulosa: maxfiy market maydonlari yo‘q', async () => {
    const { service } = setup();
    const res: any = await service.findSummariesByIds(['1001']);
    expect(res.data).toEqual([
      {
        id: '1001',
        order_number: '1001',
        status: 'waiting',
        display_status: 'waiting',
        returned_to_warehouse_at: null,
        total_price: 150000,
        customer_name: 'Ali',
        customer_phone: '+998901234567',
        region_name: 'Toshkent',
        district_name: 'Chilonzor',
        // T8: skanda maxsus belgilar.
        special_categories: ['fragile', 'liquid'],
      },
    ]);
    expect(JSON.stringify(res)).not.toMatch(/MAXFIY|tariff/);
  });

  it('noto‘g‘ri/takror id lar tashlanadi va 100 tadan oshmaydi', async () => {
    const { service, orderRepo } = setup();
    const ids = [
      ...Array.from({ length: 150 }, (_, i) => String(i + 1)),
      '1',
      'abc',
      null,
    ];
    await service.findSummariesByIds(ids);
    const where = orderRepo.find.mock.calls[0][0].where;
    expect(where.id.value).toHaveLength(100);
    expect(where.isDeleted).toBe(false);
  });

  it('bo‘sh ro‘yxat — so‘rovsiz bo‘sh javob', async () => {
    const { service, orderRepo } = setup();
    const res: any = await service.findSummariesByIds(undefined);
    expect(res.data).toEqual([]);
    expect(orderRepo.find).not.toHaveBeenCalled();
  });
});

/**
 * (2026-12-24) `order.find_by_ids_enriched` — transfer-batch tafsilotidagi
 * N+1 (har qatorga `order.find_by_id_enriched`) o'rniga bitta SQL + bitta
 * `enrichOrders`.
 */
describe('findByIdsEnriched', () => {
  const setup = (rows: Array<Record<string, unknown>>) => {
    const orderRepo = { find: jest.fn().mockResolvedValue(rows) };
    const service = Object.create(
      OrderServiceService.prototype,
    ) as OrderServiceService;
    Object.assign(service, { orderRepo });
    const enrich = jest
      .spyOn(service as any, 'enrichOrders')
      .mockImplementation((list: any[]) =>
        Promise.resolve(
          list.map((row) => ({ ...row, market: { id: row.market_id } })),
        ),
      );
    return { service, orderRepo, enrich };
  };

  it('so‘ralgan tartibda; topilmagani null; bitta SQL va bitta enrich', async () => {
    const { service, orderRepo, enrich } = setup([
      { id: '12', market_id: '7' },
      { id: '10', market_id: '8' },
    ]);

    const res: any = await service.findByIdsEnriched(['10', '11', '12', '10']);

    expect(res.data.map((order: any) => order?.id ?? null)).toEqual([
      '10',
      null,
      '12',
    ]);
    expect(res.data[0].market).toEqual({ id: '8' });
    expect(orderRepo.find).toHaveBeenCalledTimes(1);
    const args = orderRepo.find.mock.calls[0][0];
    expect(args.where.id.value).toEqual(['10', '11', '12']);
    expect(args.where.isDeleted).toBe(false);
    // `findByIdEnriched` bilan AYNI shakl — mahsulotlar va filial ham.
    expect(args.relations).toEqual({ items: true, branch: true });
    expect(enrich).toHaveBeenCalledTimes(1);
  });

  it('200 tadan ko‘p id — 400 (chaqiruvchi bo‘laklarga bo‘ladi)', async () => {
    const { service, orderRepo } = setup([]);
    const ids = Array.from({ length: 201 }, (_, i) => String(i + 1));

    await expect(service.findByIdsEnriched(ids)).rejects.toMatchObject({
      error: expect.objectContaining({ statusCode: 400 }),
    });
    expect(orderRepo.find).not.toHaveBeenCalled();
  });

  it('bo‘sh / noto‘g‘ri id — so‘rovsiz bo‘sh ro‘yxat', async () => {
    const { service, orderRepo } = setup([]);

    const res: any = await service.findByIdsEnriched(['abc', null]);

    expect(res.data).toEqual([]);
    expect(orderRepo.find).not.toHaveBeenCalled();
  });
});
