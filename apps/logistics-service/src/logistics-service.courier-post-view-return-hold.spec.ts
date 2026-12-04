/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { of } from 'rxjs';
import { Order_status, Post_status, Where_deliver } from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';

/**
 * 2026-12-04: kuryerning «topilmagan» so'rovli buyurtmasi kuryerda «Kutilmoqda»
 * (WAITING + return_requested) qoladi. Jo'natilgan (SENT) pochtani kuryer
 * ochganda (`GET post/orders/:id`) ro'yxat faqat yo'ldagilar edi — endi shu
 * pochtaning o'z kuryeridagi WAITING + belgi (sababsiz) qatorlari ham qaytadi:
 * qabul ekrani ularni izohda sanaydi, skanerlansa so'rov qaytarib olinadi.
 */
type Row = Record<string, unknown>;

function makeService(rows: Row[], postOver: Row = {}) {
  const post = {
    id: '90',
    status: Post_status.SENT,
    courier_id: '119',
    region_id: '6',
    region: { id: '6', name: 'Buxoro' },
    branch_id: null,
    qr_code_token: 'POST-QR-90',
    order_quantity: rows.length,
    post_total_price: 0,
    createdAt: new Date('2026-12-04T10:00:00.000Z'),
    ...postOver,
  };
  const postRepo = {
    findOne: jest.fn(() => Promise.resolve({ ...post })),
    save: jest.fn((p: unknown) => Promise.resolve(p)),
  };
  const service = new LogisticsServiceService(
    postRepo as any,
    {} as any,
    {} as any,
    { send: jest.fn(() => of({})) } as any, // order
    { send: jest.fn(() => of({ data: null })) } as any, // branch
    { send: jest.fn(() => of({ data: [] })) } as any, // identity
    { send: jest.fn(() => of({})) } as any, // search
    { log: jest.fn(), logChange: jest.fn() } as any,
  );
  jest.spyOn(service as any, 'resolveScopedBranchId').mockResolvedValue(null);
  jest.spyOn(service as any, 'findHqBranchId').mockResolvedValue('1');
  jest
    .spyOn(service as any, 'findOrders')
    .mockImplementation(((query: Record<string, unknown>) =>
      Promise.resolve(
        query.post_id ? rows.map((r) => ({ ...r })) : [],
      )) as never);
  return { service };
}

const order = (id: string, over: Row = {}): Row => ({
  id,
  post_id: '90',
  status: Order_status.ON_THE_ROAD,
  where_deliver: Where_deliver.ADDRESS,
  total_price: 100_000,
  holder_type: 'COURIER',
  holder_courier_id: '119',
  return_requested: false,
  return_reason: null,
  ...over,
});

const COURIER = { id: '119', roles: ['courier'] };
const ADMIN = { id: '1', roles: ['admin'] };

const ids = (res: any) =>
  (res.data.allOrdersByPostId as Array<{ id: string }>).map((o) => o.id);

describe('12-04 — kuryer SENT pochtasi: o`z «topilmagan» so`rovli qatorlari', () => {
  const rows = [
    order('1'),
    // «topilmagan» — kuryerda «Kutilmoqda» + belgi, sababsiz → qaytadi.
    order('2', { status: Order_status.WAITING, return_requested: true }),
    // Oddiy qabul qilingan (skan) — WAITING, belgisiz → chiqmaydi (avvalgidek).
    order('3', { status: Order_status.WAITING }),
    // Marketga qaytarish niyati (sababli belgi) → chiqmaydi.
    order('4', {
      status: Order_status.WAITING,
      return_requested: true,
      return_reason: 'Mijoz rad etdi',
    }),
    // Boshqa kuryerda (qayta biriktirilgan) → chiqmaydi.
    order('5', {
      status: Order_status.WAITING,
      return_requested: true,
      holder_courier_id: '120',
    }),
    // Tasdiqlangan (filial omborida) → chiqmaydi.
    order('6', {
      status: Order_status.WAITING,
      return_requested: false,
      holder_type: 'BRANCH',
      holder_courier_id: null,
    }),
    // Sotilgan → chiqmaydi.
    order('7', { status: Order_status.SOLD }),
  ];

  it('⭐ kuryer: yo`ldagilar + o`zidagi WAITING + sababsiz belgi', async () => {
    const { service } = makeService(rows);
    const res: any = await service.getPostOrders('90', COURIER);
    expect(ids(res).sort()).toEqual(['1', '2']);
    // Sanoq ham shu ro'yxatdan (ilgari so'rovli qator ON_THE_ROAD bo'lib sanalardi).
    expect(res.data.homeOrders.homeOrders).toBe(2);
  });

  it('pochta qabul qilingan (RECEIVED) — filtr yo`q, avvalgidek hammasi', async () => {
    const { service } = makeService(rows, { status: Post_status.RECEIVED });
    const res: any = await service.getPostOrders('90', COURIER);
    expect(ids(res)).toHaveLength(rows.length);
  });

  it('admin — SENT pochtada ham filtr yo`q (avvalgidek)', async () => {
    const { service } = makeService(rows);
    const res: any = await service.getPostOrders('90', ADMIN);
    expect(ids(res)).toHaveLength(rows.length);
  });
});
