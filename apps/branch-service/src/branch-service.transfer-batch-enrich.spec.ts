import { BranchServiceService } from './branch-service.service';

/**
 * (2026-12-24) `/transfer-batches/:id` 4,8 s, `/remaining` 4,0 s (staging).
 * Sabab — har paket qatoriga alohida `order.find_by_id_enriched` (ichida
 * yana 5 RPC). Endi — bitta `order.find_by_ids_enriched` (200 talik bo'lak).
 */
type Stubbed = {
  sendOrderCommand: jest.Mock;
  loadReadableTransferBatch: jest.Mock;
  getRegionsByIds: jest.Mock;
  transferBatchBranchRefs: jest.Mock;
  assertCanReadBranch: jest.Mock;
  logger: { warn: jest.Mock };
};

const items = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `it-${index + 1}`,
    order_id: String(1000 + index),
  }));

function make(batchItems: Array<Record<string, unknown>>) {
  const svc = Object.create(BranchServiceService.prototype) as Stubbed &
    Pick<
      BranchServiceService,
      'findTransferBatchById' | 'findRemainingTransferBatchById'
    >;
  const batch = {
    id: '1',
    source_branch_id: '3',
    destination_branch_id: '4',
    items: batchItems,
  };
  svc.loadReadableTransferBatch = jest.fn(() =>
    Promise.resolve({
      response: { statusCode: 200, data: batch },
      sourceBranchId: '3',
      destinationBranchId: '4',
    }),
  );
  svc.sendOrderCommand = jest.fn(
    (cmd: string, payload: { id?: string; ids?: string[] }) => {
      if (cmd === 'order.find_by_ids_enriched') {
        // Topilmagani (1001) — null, qolganlari so'ralgan tartibda.
        return Promise.resolve({
          statusCode: 200,
          data: (payload.ids ?? []).map((id) =>
            id === '1001' ? null : { id, total_price: 100 },
          ),
        });
      }
      if (cmd === 'order.transfer_batch.find_by_id') {
        return Promise.resolve({ statusCode: 200, data: batch });
      }
      if (cmd === 'order.transfer_batch.find_remaining') {
        return Promise.resolve({ statusCode: 200, data: batch });
      }
      return Promise.resolve({});
    },
  );
  svc.getRegionsByIds = jest.fn(() => Promise.resolve(new Map()));
  svc.transferBatchBranchRefs = jest.fn(() => Promise.resolve(new Map()));
  svc.assertCanReadBranch = jest.fn(() => Promise.resolve());
  svc.logger = { warn: jest.fn() };
  return svc;
}

const ADMIN = { id: '1', roles: ['admin'] };
const enrichCalls = (svc: Stubbed) =>
  svc.sendOrderCommand.mock.calls.filter(
    ([cmd]) => cmd === 'order.find_by_ids_enriched',
  );

describe('transfer-batch tafsiloti — buyurtmalar bitta so`rovda (N+1 emas)', () => {
  it('⭐ 50 qatorli paket: bitta `order.find_by_ids_enriched`, `find_by_id_enriched` yo`q', async () => {
    const svc = make(items(50));

    const res = (await svc.findTransferBatchById('1', ADMIN)) as {
      items: Array<{ order_id: string; order: { id: string } | null }>;
    };

    expect(enrichCalls(svc)).toHaveLength(1);
    expect(enrichCalls(svc)[0][1]).toEqual({
      ids: items(50).map((item) => item.order_id),
    });
    expect(svc.sendOrderCommand).not.toHaveBeenCalledWith(
      'order.find_by_id_enriched',
      expect.anything(),
    );
    expect(res.items).toHaveLength(50);
    expect(res.items[0].order).toEqual({ id: '1000', total_price: 100 });
    // Topilmagan buyurtma — avvalgidek `order: null`, paket yiqilmaydi.
    expect(res.items[1].order).toBeNull();
  });

  it('450 qatorli paket — 200 talik uchta bo`lak', async () => {
    const svc = make(items(450));

    await svc.findTransferBatchById('1', ADMIN);

    expect(enrichCalls(svc).map(([, payload]) => payload.ids.length)).toEqual([
      200, 200, 50,
    ]);
  });

  it('order-service javob bermasa — hamma `order: null`, paket qaytadi', async () => {
    const svc = make(items(3));
    svc.sendOrderCommand.mockImplementation((cmd: string) =>
      cmd === 'order.find_by_ids_enriched'
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve({}),
    );

    const res = (await svc.findTransferBatchById('1', ADMIN)) as {
      items: Array<{ order: unknown }>;
    };

    expect(res.items.map((item) => item.order)).toEqual([null, null, null]);
    expect(svc.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('`/remaining` ham bitta so`rov bilan', async () => {
    const svc = make(items(30));

    const res = (await svc.findRemainingTransferBatchById('1', ADMIN)) as {
      items: Array<{ order: unknown }>;
    };

    expect(enrichCalls(svc)).toHaveLength(1);
    expect(res.items).toHaveLength(30);
  });
});
