/// <reference types="jest" />
import { RpcException } from '@nestjs/microservices';
import { OrderServiceService } from './order-service.service';

/**
 * qop-3 (Rizo, 2026-12-09) — hamkor posilkani YANGI QOP bilan qayta
 * yuborganda qop maydonlari faqat `new` (Elchi hali qabul qilmagan)
 * posilkada yangilanadi; shart BITTA shartli UPDATE ichida.
 */
function buildSvc(opts: {
  affected: number;
  current?: Record<string, unknown> | null;
}) {
  const svc: any = Object.create(OrderServiceService.prototype);
  svc.orderRepo = {
    update: jest.fn(() => Promise.resolve({ affected: opts.affected })),
    findOne: jest.fn(() => Promise.resolve(opts.current ?? null)),
  };
  return svc;
}

const NEXT = {
  external_batch_ref: 'QOP-B',
  external_batch_token: 'QR-B',
  external_batch_size: 12,
};

describe('OrderServiceService.updatePartnerBatch (qop-3)', () => {
  it('`new` posilka — qop yangilanadi, shart status/manba/o`chirilmagan', async () => {
    const svc = buildSvc({ affected: 1 });

    const res: any = await svc.updatePartnerBatch({ id: '900', ...NEXT });

    expect(svc.orderRepo.update).toHaveBeenCalledWith(
      { id: '900', isDeleted: false, status: 'new', source: 'external' },
      NEXT,
    );
    expect(res.data).toMatchObject({ id: '900', applied: true, ...NEXT });
    // Yangilangan bo'lsa qayta o'qilmaydi.
    expect(svc.orderRepo.findOne).not.toHaveBeenCalled();
  });

  it('qabul qilingan posilka — o`zgarmaydi, JORIY qop qaytadi', async () => {
    const svc = buildSvc({
      affected: 0,
      current: {
        id: '900',
        status: 'received',
        external_batch_ref: 'QOP-A',
        external_batch_token: 'QR-A',
        external_batch_size: 12,
      },
    });

    const res: any = await svc.updatePartnerBatch({ id: '900', ...NEXT });

    expect(res.data).toEqual({
      id: '900',
      applied: false,
      status: 'received',
      external_batch_ref: 'QOP-A',
      external_batch_token: 'QR-A',
      external_batch_size: 12,
    });
  });

  it('posilka yo`q — 404', async () => {
    const svc = buildSvc({ affected: 0, current: null });
    await expect(
      svc.updatePartnerBatch({ id: '900', ...NEXT }),
    ).rejects.toBeInstanceOf(RpcException);
  });

  it('qop maydonlari bo`sh bo`lsa null yoziladi (undefined EMAS)', async () => {
    const svc = buildSvc({ affected: 1 });
    await svc.updatePartnerBatch({
      id: '900',
      external_batch_ref: 'QOP-C',
    } as any);
    expect(svc.orderRepo.update).toHaveBeenCalledWith(expect.anything(), {
      external_batch_ref: 'QOP-C',
      external_batch_token: null,
      external_batch_size: null,
    });
  });
});
