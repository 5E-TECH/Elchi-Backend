import { of } from 'rxjs';
import { OrderServiceService } from './order-service.service';

/**
 * `order.find_for_print` (yorliq/chek) — tuman boshqa viloyatga o'tkazilgan
 * bo'lsa `region_name` — o'tkazilgan (xizmat) viloyat (ega, 2026-12-06).
 * Buyurtma `region_id` si geografik qoladi (14), chekda esa «Xorazm».
 */
const DISTRICTS = [
  {
    id: '180',
    name: "To'rtko'l",
    region_id: '14',
    region: { id: '14', name: "Qoraqalpog'iston Respublikasi" },
    assigned_region: '9',
    assignedToRegion: { id: '9', name: 'Xorazm' },
  },
  {
    id: '50',
    name: 'Asaka',
    region_id: '3',
    region: { id: '3', name: 'Andijon' },
    assigned_region: '3',
    assignedToRegion: { id: '3', name: 'Andijon' },
  },
];
const REGIONS = [
  { id: '14', name: "Qoraqalpog'iston Respublikasi" },
  { id: '3', name: 'Andijon' },
];

function setup() {
  const orders = [
    {
      id: '8070',
      district_id: '180',
      region_id: '14',
      customer_id: '1',
      market_id: '2',
      items: [],
    },
    {
      id: '9000',
      district_id: '50',
      region_id: '3',
      customer_id: '1',
      market_id: '2',
      items: [],
    },
  ];
  const orderRepo = { find: jest.fn().mockResolvedValue(orders) };
  const reply = (rows: unknown[]) => of({ data: rows });
  const identityClient = { send: jest.fn(() => reply([])) };
  const logisticsClient = {
    send: jest.fn((pattern: { cmd: string }) =>
      reply(
        pattern.cmd === 'logistics.district.find_by_ids'
          ? DISTRICTS
          : pattern.cmd === 'logistics.region.find_by_ids'
            ? REGIONS
            : [],
      ),
    ),
  };
  const catalogClient = { send: jest.fn(() => reply([])) };
  const stub = {} as never;
  const service = new OrderServiceService(
    stub, // dataSource
    orderRepo as never,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub, // search
    identityClient as never,
    logisticsClient as never,
    catalogClient as never,
    stub,
    stub,
    stub,
    stub,
    stub,
    { log: jest.fn() } as never, // activityLog
    stub,
  );
  return { service };
}

describe('order.find_for_print — o‘tkazilgan tuman chekida xizmat viloyati', () => {
  it('o‘tkazilgan tuman — «Xorazm»; boshqasi avvalgidek; region_id o‘zgarmaydi', async () => {
    const { service } = setup();

    const res = (await service.findOrdersForPrint(['8070', '9000'])) as {
      data: Array<{
        id: string;
        region_name: string;
        district_name: string;
        region_id: string | null;
      }>;
    };

    expect(res.data).toEqual([
      expect.objectContaining({
        id: '8070',
        region_name: 'Xorazm',
        district_name: "To'rtko'l",
        region_id: '14',
      }),
      expect.objectContaining({
        id: '9000',
        region_name: 'Andijon',
        district_name: 'Asaka',
        region_id: '3',
      }),
    ]);
  });
});
