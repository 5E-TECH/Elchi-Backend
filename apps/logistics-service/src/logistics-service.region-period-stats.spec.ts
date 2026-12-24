/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { of, throwError } from 'rxjs';
import { RpcException } from '@nestjs/microservices';
import {
  LogisticsServiceService,
  summarizeRegionPeriodRows,
} from './logistics-service.service';

/**
 * (2026-12-24, ega «Davrda nima bo'ldi») `/regions` va viloyat tafsiloti
 * bosh sahifa bilan AYNI ta'rifda: qabul (yaratilgan), sotilgan (sotilgan
 * sanasi), bekor (bekor qilingan sanasi), jarayonda (davrda qabul qilinib
 * hali faol). Staging 12-24: bosh sahifa bekor 698 / jarayonda 158, `/regions`
 * bekor 667 / jarayonda 189 edi (jami ikkalasida 918).
 */
const REGIONS = [
  {
    id: '5',
    name: 'Samarqand',
    sato_code: '1718',
    logist_id: null,
    districts: [],
  },
  {
    id: '9',
    name: 'Jizzax',
    sato_code: '1708',
    logist_id: null,
    districts: [],
  },
];

function setup(orderReply: () => unknown) {
  const orderClient = { send: jest.fn(() => orderReply()) };
  const service = new LogisticsServiceService(
    {} as any,
    {
      find: jest.fn(() => Promise.resolve(REGIONS.map((r) => ({ ...r })))),
    } as any,
    {} as any,
    orderClient as any,
    { send: jest.fn(() => of({})) } as any,
    {
      send: jest.fn(() => of({ data: [] })),
    } as any,
    { send: jest.fn(() => of({})) } as any,
    { log: jest.fn(), logChange: jest.fn() } as any,
  );
  const findOrders = jest.spyOn(service as any, 'findOrders');
  return { service, orderClient, findOrders };
}

const ADMIN = { id: '1', roles: ['admin'] };

describe('2026-12-24 — /regions: bosh sahifa bilan AYNI ta`rif', () => {
  it('⭐ order-service agregatidan: bekor qabuldan ko`p bo`lsa ham jarayonda haqiqiy son, muvaffaqiyat yakunlanganlar ichida', async () => {
    const { service, orderClient, findOrders } = setup(() =>
      of({
        group: 'region',
        items: [
          // Samarqand: 10 qabul (3 tasi hali faol), davrda 4 sotildi,
          // 12 bekor qilindi (eski buyurtmalar ham).
          {
            region_id: '5',
            accepted: 10,
            in_progress: 3,
            sold: 4,
            cancelled: 12,
            revenue: 400_000,
          },
          {
            region_id: '9',
            accepted: 2,
            in_progress: 2,
            sold: 0,
            cancelled: 0,
            revenue: 0,
          },
          // Viloyatsiz buyurtmalar — viloyatlar qatoriga tushmaydi.
          {
            region_id: null,
            accepted: 7,
            in_progress: 7,
            sold: 0,
            cancelled: 0,
            revenue: 0,
          },
        ],
      }),
    );

    const res: any = await service.getAllRegionsStats(
      '2026-12-01',
      '2026-12-31',
      ADMIN,
    );

    expect(findOrders).not.toHaveBeenCalled();
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.analytics.region_period_stats' },
      { startDate: '2026-12-01', endDate: '2026-12-31', group: 'region' },
    );
    const samarqand = res.data.regions.find((r: any) => r.id === '5');
    expect(samarqand).toEqual(
      expect.objectContaining({
        totalOrders: 10,
        deliveredOrders: 4,
        cancelledOrders: 12,
        // ilgari FE: max(0, 10 − 4 − 12) = 0 (soxta)
        pendingOrders: 3,
        revenue: 400_000,
      }),
    );
    expect(res.data.summary).toEqual(
      expect.objectContaining({
        totalOrders: 12,
        deliveredOrders: 4,
        cancelledOrders: 12,
        pendingOrders: 5,
        totalRevenue: 400_000,
      }),
    );
  });

  it('order-service javob bermasa — 503 (0 lar bilan «hammasi joyida» emas)', async () => {
    const { service } = setup(() => throwError(() => new Error('timeout')));
    await expect(
      service.getAllRegionsStats(undefined, undefined, ADMIN),
    ).rejects.toBeInstanceOf(RpcException);
  });

  it('summarizeRegionPeriodRows: muvaffaqiyat = sotilgan ÷ (sotilgan + bekor)', () => {
    expect(
      summarizeRegionPeriodRows([
        {
          region_id: '5',
          accepted: 10,
          in_progress: 3,
          sold: 4,
          cancelled: 12,
          revenue: 1,
        },
        {
          region_id: '5',
          accepted: 1,
          in_progress: 0,
          sold: 4,
          cancelled: 0,
          revenue: 2,
        },
      ]),
    ).toEqual({
      totalOrders: 11,
      deliveredOrders: 8,
      cancelledOrders: 12,
      pendingOrders: 3,
      totalRevenue: 3,
      successRate: 40,
    });
    expect(summarizeRegionPeriodRows([]).successRate).toBe(0);
  });
});
