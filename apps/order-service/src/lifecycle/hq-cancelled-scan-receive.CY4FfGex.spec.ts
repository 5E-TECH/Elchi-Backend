import { of } from 'rxjs';
import { Order_status } from '@app/common';
import { OrderHolderType } from '../entities/order.entity';
import {
  HQ_CANCELLED_RECEIVE_CONFLICT_REASON,
  HQ_CANCELLED_SCAN_RECEIVED_TRACKING_ACTION,
  OrderLifecycleService,
} from './order-lifecycle.service';

/**
 * CY4FfGex — «Rad etilgan → Tezkor qabul» (logistics
 * `hqScanReceiveCanceledOrder` → `order.update` + `hq_cancelled_receive`):
 * pochtasiz «Bekor · filialda» buyurtma HQ ga o'tadi. Holat o'zgarmaydi
 * (`cancelled`), lekin tarixda «HQ … filialidan skaner bilan qabul qildi»
 * qatori va custody hodisasi bo'lishi shart; moliya hodisasi YO'Q; shu orada
 * o'zgargan buyurtma (qabul qilingan, pochtaga solingan) yozilmaydi (409).
 */
function makeService(
  order: Record<string, unknown>,
  /** Tranzaksiya ichida qulf bilan o'qilgan qator (shu orada boshqa commit). */
  lockedRow?: Record<string, unknown>,
) {
  const committed = { ...order };
  const service: any = Object.create(OrderLifecycleService.prototype);
  service.findById = jest.fn().mockResolvedValue(order);
  service.resolveHolderFromState = jest.fn(
    (branchId: string | null, courierId: string | null) =>
      Promise.resolve(
        courierId
          ? {
              holder_type: OrderHolderType.COURIER,
              holder_branch_id: branchId,
              holder_courier_id: courierId,
            }
          : branchId && branchId !== '1'
            ? {
                holder_type: OrderHolderType.BRANCH,
                holder_branch_id: branchId,
                holder_courier_id: null,
              }
            : {
                holder_type: OrderHolderType.HQ,
                holder_branch_id: null,
                holder_courier_id: null,
              },
      ),
  );
  service.resolveBranchTrackingLabel = jest.fn((branchId: string) =>
    Promise.resolve(`Samarqand (ID: ${branchId})`),
  );
  service.identityClient = { send: jest.fn(() => of({ data: [] })) };
  service.custody = {
    createTrackingEvent: jest.fn().mockResolvedValue(undefined),
    createCustodyEvent: jest.fn().mockResolvedValue(undefined),
    toTrackingRole: jest.fn(() => 'admin'),
  };
  service.orderWarehouse = { onOrderWritten: jest.fn() };
  service.syncOrderToSearch = jest.fn().mockResolvedValue(undefined);
  service.enqueueFinanceOnStatusChange = jest.fn().mockResolvedValue(undefined);
  const save = jest.fn((row) => row);
  const manager = {
    getRepository: jest.fn(() => ({
      save,
      findOne: jest.fn(() => Promise.resolve(lockedRow ?? committed)),
    })),
  };
  return { service, manager, save };
}

const atBranch = () => ({
  id: '101',
  status: Order_status.CANCELLED,
  post_id: '500',
  canceled_post_id: null,
  branch_id: '10',
  holder_type: OrderHolderType.BRANCH,
  holder_branch_id: '10',
  holder_courier_id: null,
  courier_id: null,
  total_price: 100_000,
});

const receiveDto = { branch_id: '1', courier_id: null, assigned_at: null };
const receiveRequester = {
  id: '2',
  roles: ['admin'],
  note: 'Canceled order received by HQ via scan (from branch, no post)',
  hq_cancelled_receive: { from_branch_id: '10' },
};

const statusOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (err: any) {
    return err?.getError?.() as { statusCode?: number; reason?: string };
  }
  return null;
};

describe('cancelled_hq_scan_received — HQ filialdagi bekor buyurtmani skaner bilan qabul qildi', () => {
  it('holder → HQ, holat cancelled qoladi; bitta tarix qatori, custody hodisasi, moliya yo‘q', async () => {
    const order = atBranch();
    const { service, manager, save } = makeService(order);

    await service.updateFull('101', receiveDto, receiveRequester, manager);

    expect(order).toMatchObject({
      status: Order_status.CANCELLED,
      branch_id: '1',
      holder_type: OrderHolderType.HQ,
      holder_branch_id: null,
      total_price: 100_000,
    });
    expect(save).toHaveBeenCalled();
    expect(service.custody.createTrackingEvent).toHaveBeenCalledTimes(1);
    expect(service.custody.createTrackingEvent.mock.calls[0][0]).toMatchObject({
      order_id: '101',
      from_status: Order_status.CANCELLED,
      to_status: Order_status.CANCELLED,
      action: HQ_CANCELLED_SCAN_RECEIVED_TRACKING_ACTION,
      description:
        'Bosh ofis bekor qilingan buyurtmani Samarqand (ID: 10) filialidan skaner bilan qabul qildi',
      changed_by: '2',
      old_value: { holder_type: 'BRANCH', holder_branch_id: '10' },
      new_value: { holder_type: 'HQ', holder_branch_id: null },
      metadata: {
        source_type: 'BRANCH',
        source_branch_id: '10',
        received_by_hq: true,
        received_by: '2',
        via: 'hq_scan',
      },
    });
    // Filial nomi tizim nomidan (HQ registratori boshqa filialni o'qiy olmaydi).
    expect(service.resolveBranchTrackingLabel).toHaveBeenCalledWith('10', null);
    expect(service.custody.createCustodyEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        from_holder_type: 'BRANCH',
        from_branch_id: '10',
        to_holder_type: 'HQ',
      }),
      expect.anything(),
    );
    // Holat o'zgarmadi — moliya hodisasi chaqirilmaydi.
    expect(service.enqueueFinanceOnStatusChange).not.toHaveBeenCalled();
    // Markaziy ombor qaytishi shu belgi bilan.
    expect(service.orderWarehouse.onOrderWritten).toHaveBeenCalledWith(
      expect.objectContaining({
        oldStatus: Order_status.CANCELLED,
        previousHolderType: 'BRANCH',
        previousHolderBranchId: '10',
        hqCancelledReceive: true,
      }),
      manager,
    );
  });

  it('belgisiz oddiy filial o‘zgarishi — bu tarix qatori yozilmaydi, omborga belgi false', async () => {
    const { service, manager } = makeService(atBranch());
    await service.updateFull(
      '101',
      receiveDto,
      { id: '2', roles: ['admin'], note: 'district rehome' },
      manager,
    );
    expect(service.custody.createTrackingEvent).not.toHaveBeenCalled();
    expect(service.orderWarehouse.onOrderWritten).toHaveBeenCalledWith(
      expect.objectContaining({ hqCancelledReceive: false }),
      manager,
    );
  });

  it.each([
    [
      'allaqachon HQ’da',
      { holder_type: 'HQ', holder_branch_id: null, branch_id: '1' },
    ],
    [
      'filial pochtaga solgan',
      { status: Order_status.CANCELLED_SENT, canceled_post_id: '77' },
    ],
    ['boshqa filialda', { holder_branch_id: '20', branch_id: '20' }],
    [
      'marketga topshirilgan',
      { status: Order_status.RETURNED_TO_MARKET, holder_type: 'MARKET' },
    ],
  ])('409 — buyurtma %s: hech narsa yozilmaydi', async (_label, extra) => {
    const order = { ...atBranch(), ...extra };
    const { service, manager, save } = makeService(order);
    const error = await statusOf(() =>
      service.updateFull('101', receiveDto, receiveRequester, manager),
    );
    expect(error).toMatchObject({
      statusCode: 409,
      reason: HQ_CANCELLED_RECEIVE_CONFLICT_REASON,
    });
    expect(save).not.toHaveBeenCalled();
    expect(service.custody.createTrackingEvent).not.toHaveBeenCalled();
  });

  it('bir vaqtda ikki skan: qulf ostida qayta tekshiriladi — ikkinchisi 409, yozilmaydi', async () => {
    const { service, manager, save } = makeService(atBranch(), {
      ...atBranch(),
      holder_type: OrderHolderType.HQ,
      holder_branch_id: null,
      branch_id: '1',
    });
    const error = await statusOf(() =>
      service.updateFull('101', receiveDto, receiveRequester, manager),
    );
    expect(error).toMatchObject({ statusCode: 409 });
    expect(save).not.toHaveBeenCalled();
    expect(service.custody.createTrackingEvent).not.toHaveBeenCalled();
  });
});
