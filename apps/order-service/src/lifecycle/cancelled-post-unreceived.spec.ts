import { of } from 'rxjs';
import { Order_status } from '@app/common';
import { CANCELLED_POST_UNRECEIVED_TRACKING_ACTION } from '../cancel-return/cancel-unreceived';
import { OrderLifecycleService } from './order-lifecycle.service';

/**
 * Ega 2026-12-20: bekor pochtada qabul qilinmagan buyurtma jo'natuvchining
 * (kuryer / filial) oddiy bekorlariga qaytadi — tarixda «qabul qilinmadi»
 * qatori va buyurtmada `cancel_unreceived` belgisi. Bu qabul ham, kuryerga
 * yangidan berish ham EMAS.
 */
function makeService(order: Record<string, unknown>) {
  const committed = { ...order };
  const service: any = Object.create(OrderLifecycleService.prototype);
  service.findById = jest.fn().mockResolvedValue(order);
  service.lookup = { getHqBranchId: jest.fn().mockResolvedValue('1') };
  service.resolveBranchTrackingLabel = jest.fn().mockResolvedValue('Navoiy');
  service.resolveUserTrackingName = jest.fn().mockResolvedValue('Alisher');
  service.identityClient = { send: jest.fn(() => of({ data: [] })) };
  service.custody = {
    createTrackingEvent: jest.fn().mockResolvedValue(undefined),
    createCustodyEvent: jest.fn().mockResolvedValue(undefined),
    toTrackingRole: jest.fn(() => 'admin'),
  };
  service.orderWarehouse = {
    onOrderWritten: jest.fn().mockResolvedValue(undefined),
  };
  service.orderNotifications = {
    onCourierAssigned: jest.fn().mockResolvedValue(undefined),
  };
  service.signalCarrierCourierChange = jest.fn().mockResolvedValue(undefined);
  service.syncOrderToSearch = jest.fn().mockResolvedValue(undefined);
  service.enqueueFinanceOnStatusChange = jest.fn().mockResolvedValue(undefined);
  const manager = {
    getRepository: jest.fn(() => ({
      save: jest.fn((row) => row),
      findOne: jest.fn(() => Promise.resolve(committed)),
    })),
  };
  return { service, manager };
}

const inPost = (over: Record<string, unknown> = {}) => ({
  id: '701',
  status: Order_status.CANCELLED_SENT,
  canceled_post_id: '77',
  branch_id: '1',
  holder_type: 'HQ',
  holder_branch_id: null,
  holder_courier_id: null,
  courier_id: null,
  cancel_unreceived: null,
  ...over,
});
const release = (courierId: string | null) => ({
  status: Order_status.CANCELLED,
  branch_id: '10',
  courier_id: courierId,
  assigned_at: null,
  canceled_post_id: null,
});
const requester = (over: Record<string, unknown> = {}) => ({
  id: '3',
  roles: ['admin'],
  canceled_post_guard: { post_id: '77' },
  canceled_post_unreceived: {
    post_id: '77',
    by_hq: true,
    by_branch_id: '1',
    by_branch_name: null,
    to_branch_name: 'Navoiy',
    ...over,
  },
});

describe('cancelled_post_unreceived — bekor pochtada qabul qilinmadi', () => {
  it('⭐ kuryerga qaytdi: holat, ushlovchi, belgi va tarix qatori', async () => {
    const order = inPost();
    const { service, manager } = makeService(order);

    await service.updateFull('701', release('7'), requester(), manager);

    expect(order).toMatchObject({
      status: Order_status.CANCELLED,
      canceled_post_id: null,
      holder_type: 'COURIER',
      holder_courier_id: '7',
      holder_branch_id: '10',
      cancel_unreceived: {
        at: expect.any(String),
        post_id: '77',
        holder_type: 'COURIER',
        by_hq: true,
        by_branch_id: '1',
        by_branch_name: null,
      },
    });
    expect(service.custody.createTrackingEvent).toHaveBeenCalledTimes(1);
    expect(service.custody.createTrackingEvent.mock.calls[0][0]).toMatchObject({
      from_status: Order_status.CANCELLED_SENT,
      to_status: Order_status.CANCELLED,
      action: CANCELLED_POST_UNRECEIVED_TRACKING_ACTION,
      description:
        'Bosh ofis bekor pochtada qabul qilmadi — buyurtma kuryerga (Alisher) qaytdi',
      metadata: {
        canceled_post_id: '77',
        by_hq: true,
        returned_to: 'COURIER',
        courier_id: '7',
      },
    });
  });

  it('⭐ filialga qaytdi: filial qabul qilmagani ham nomi bilan', async () => {
    const order = inPost();
    const { service, manager } = makeService(order);

    await service.updateFull(
      '701',
      release(null),
      requester({ by_hq: false, by_branch_id: '20', by_branch_name: 'Buxoro' }),
      manager,
    );

    expect(order).toMatchObject({
      holder_type: 'BRANCH',
      holder_branch_id: '10',
      cancel_unreceived: {
        holder_type: 'BRANCH',
        by_hq: false,
        by_branch_id: '20',
        by_branch_name: 'Buxoro',
      },
    });
    expect(
      service.custody.createTrackingEvent.mock.calls[0][0].description,
    ).toBe(
      'Buxoro bekor pochtada qabul qilmadi — buyurtma filialga (Navoiy) qaytdi',
    );
  });

  it('⭐ ombor harakati, «kuryerga biriktirildi» xabari va yetkazuvchi signali yo‘q', async () => {
    const { service, manager } = makeService(inPost());

    await service.updateFull('701', release('7'), requester(), manager);

    expect(service.orderWarehouse.onOrderWritten).not.toHaveBeenCalled();
    expect(service.orderNotifications.onCourierAssigned).not.toHaveBeenCalled();
    expect(service.signalCarrierCourierChange).not.toHaveBeenCalled();
    expect(service.syncOrderToSearch).toHaveBeenCalled();
  });

  it('⭐ shu orada boshqa xodim qabul qilgan — 409, belgi qo‘yilmaydi', async () => {
    const order = inPost({
      status: Order_status.CANCELLED,
      canceled_post_id: null,
    });
    const { service, manager } = makeService(order);

    await expect(
      service.updateFull('701', release('7'), requester(), manager),
    ).rejects.toBeTruthy();
    expect(order.cancel_unreceived).toBeNull();
    expect(service.custody.createTrackingEvent).not.toHaveBeenCalled();
  });

  describe('belgi qachon o‘chadi', () => {
    const marked = (over: Record<string, unknown> = {}) =>
      inPost({
        status: Order_status.CANCELLED,
        canceled_post_id: null,
        branch_id: '10',
        holder_type: 'COURIER',
        holder_branch_id: '10',
        holder_courier_id: '7',
        courier_id: '7',
        cancel_unreceived: { at: 'x', post_id: '77', holder_type: 'COURIER' },
        ...over,
      });

    it('⭐ kuryer qayta jo‘natdi', async () => {
      const order = marked();
      const { service, manager } = makeService(order);
      await service.updateFull(
        '701',
        {
          status: Order_status.CANCELLED_SENT,
          branch_id: '1',
          courier_id: null,
          assigned_at: null,
          canceled_post_id: '90',
        },
        { id: '7', roles: ['courier'] },
        manager,
      );
      expect(order.cancel_unreceived).toBeNull();
    });

    it('izoh tahriri belgini o‘chirmaydi', async () => {
      const order = marked();
      const { service, manager } = makeService(order);
      await service.updateFull(
        '701',
        { comment: 'x' },
        { id: '1', roles: ['admin'] },
        manager,
      );
      expect(order.cancel_unreceived).toMatchObject({ post_id: '77' });
    });
  });
});
