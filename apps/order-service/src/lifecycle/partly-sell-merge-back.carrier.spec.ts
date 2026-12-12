import { OrderLifecycleService } from './order-lifecycle.service';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';

/**
 * Carrier API ultracode review — qisman sotuv rollback'ida bola buyurtma
 * qatorlari ota buyurtmaga qaytariladi (`mergePartialChildrenBack`).
 *
 * BUG: kalit `String(item.product_id)` edi — katalogsiz (nomli) qatorlarning
 * hammasi `"null"` kalitiga tushib BITTA ota qatorga yig'ilardi.
 */
const REQUESTER = { id: '55' };

describe('mergePartialChildrenBack — katalogsiz qatorlar aralashmaydi', () => {
  type ItemRow = {
    id: string;
    order_id: string;
    product_id: string | null;
    product_name: string | null;
    quantity: number;
  };

  function setup(
    parentItems: ItemRow[],
    childItems: ItemRow[],
    /** Tarixda `cancelled (sent)` bo'lgan bola id'lari. */
    sentInCanceledPost: string[] = [],
  ) {
    const items = [...parentItems, ...childItems];
    const parent = {
      id: '900',
      total_price: 100000,
      product_quantity: 1,
    } as unknown as Order;
    const child = {
      id: '901',
      total_price: 200000,
      product_quantity: 2,
      parent_order_id: '900',
    };
    const orderRepo = {
      findOne: jest.fn(() => Promise.resolve(parent)),
      find: jest.fn(() => Promise.resolve([child])),
      save: jest.fn((v: unknown) => Promise.resolve(v)),
    };
    let nextId = 100;
    const itemRepo = {
      find: jest.fn(({ where }: { where: { order_id: string } }) =>
        Promise.resolve(items.filter((i) => i.order_id === where.order_id)),
      ),
      create: jest.fn((v: Partial<ItemRow>) => ({ ...v })),
      save: jest.fn((v: ItemRow) => {
        if (!v.id) {
          v.id = String(nextId++);
          items.push(v);
        }
        return Promise.resolve(v);
      }),
    };
    const trackingRepo = {
      find: jest.fn(() =>
        Promise.resolve(sentInCanceledPost.map((order_id) => ({ order_id }))),
      ),
    };
    const manager = {
      getRepository: (entity: unknown) =>
        entity === Order
          ? orderRepo
          : entity === OrderItem
            ? itemRepo
            : entity === OrderTracking
              ? trackingRepo
              : null,
    };
    const svc = Object.create(OrderLifecycleService.prototype) as {
      mergePartialChildrenBack: (
        m: unknown,
        o: Order,
        requester: { id: string },
      ) => Promise<number>;
      removeOrderFromSearch: jest.Mock;
      syncOrderToSearch: jest.Mock;
      voidOpenExtraCostApprovals: jest.Mock;
    };
    svc.removeOrderFromSearch = jest.fn(() => Promise.resolve());
    svc.syncOrderToSearch = jest.fn(() => Promise.resolve());
    // (hwTkXsGi) qoldiqdagi ochiq qo'shimcha xarajat yopilishi — bu yerda tekshirilmaydi.
    svc.voidOpenExtraCostApprovals = jest.fn(() => Promise.resolve());
    return { svc, manager, parent, items, itemRepo, orderRepo, trackingRepo };
  }

  it('⭐ ikkita nomli (product_id null) qator — har biri O‘Z qatoriga qaytadi', async () => {
    const ctx = setup(
      [
        {
          id: '1',
          order_id: '900',
          product_id: null,
          product_name: 'Kurtka',
          quantity: 1,
        },
        {
          id: '2',
          order_id: '900',
          product_id: null,
          product_name: 'Shim',
          quantity: 0,
        },
      ],
      [
        {
          id: '3',
          order_id: '901',
          product_id: null,
          product_name: 'Kurtka',
          quantity: 1,
        },
        {
          id: '4',
          order_id: '901',
          product_id: null,
          product_name: 'Shim',
          quantity: 1,
        },
      ],
    );

    await expect(
      ctx.svc.mergePartialChildrenBack(ctx.manager, ctx.parent, REQUESTER),
    ).resolves.toBe(1);

    const parentLines = ctx.items.filter((i) => i.order_id === '900');
    expect(parentLines.map((i) => [i.product_name, i.quantity])).toEqual([
      ['Kurtka', 2],
      ['Shim', 1],
    ]);
  });

  it('ota qatori yo‘q nomli bola qatori — product_id null + nomi bilan qayta yaratiladi', async () => {
    const ctx = setup(
      [
        {
          id: '1',
          order_id: '900',
          product_id: '7',
          product_name: null,
          quantity: 1,
        },
      ],
      [
        {
          id: '3',
          order_id: '901',
          product_id: null,
          product_name: 'Sumka',
          quantity: 2,
        },
      ],
    );
    await ctx.svc.mergePartialChildrenBack(ctx.manager, ctx.parent, REQUESTER);
    const recreated = ctx.items.find(
      (i) => i.order_id === '900' && i.product_name === 'Sumka',
    );
    expect(recreated).toMatchObject({ product_id: null, quantity: 2 });
    // `"null"` satri bigint ustunga ketmaydi.
    expect(ctx.items.some((i) => i.product_id === 'null')).toBe(false);
  });

  it('katalog mahsuloti (product_id bor) — avvalgidek product_id bo‘yicha', async () => {
    const ctx = setup(
      [
        {
          id: '1',
          order_id: '900',
          product_id: '7',
          product_name: null,
          quantity: 1,
        },
      ],
      [
        {
          id: '3',
          order_id: '901',
          product_id: '7',
          product_name: null,
          quantity: 2,
        },
      ],
    );
    await ctx.svc.mergePartialChildrenBack(ctx.manager, ctx.parent, REQUESTER);
    expect(
      ctx.items.filter((i) => i.order_id === '900').map((i) => i.quantity),
    ).toEqual([3]);
  });

  it('⭐ qaytarish pochtasiga tushgan qoldiq (canceled_post_id) ota buyurtmaga QO‘SHILMAYDI', async () => {
    const ctx = setup([], []);
    await ctx.svc.mergePartialChildrenBack(ctx.manager, ctx.parent, REQUESTER);
    const where = (
      ctx.orderRepo.find.mock.calls[0][0] as {
        where: Record<string, unknown>;
      }
    ).where;
    // TypeORM IsNull() — FindOperator 'isNull'.
    expect(where.canceled_post_id).toMatchObject({ _type: 'isNull' });
  });

  it('⭐ qaytish pochtasi QABUL qilingan qoldiq (tarixda `cancelled (sent)`, `canceled_post_id` tozalangan) ota buyurtmaga QO‘SHILMAYDI', async () => {
    const ctx = setup(
      [
        {
          id: 'p1',
          order_id: '900',
          product_id: '41',
          product_name: 'Quloqchin',
          quantity: 1,
        },
      ],
      [
        {
          id: 'c1',
          order_id: '901',
          product_id: '41',
          product_name: 'Quloqchin',
          quantity: 2,
        },
      ],
      ['901'],
    );
    const merged = await ctx.svc.mergePartialChildrenBack(
      ctx.manager,
      ctx.parent,
      REQUESTER,
    );

    expect(merged).toBe(0);
    expect(ctx.trackingRepo.find).toHaveBeenCalledTimes(1);
    const where = (
      ctx.trackingRepo.find.mock.calls[0] as unknown as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(where.to_status).toBe('cancelled (sent)');
    expect(where.order_id).toMatchObject({ _type: 'in', _value: ['901'] });
    // Ota mahsuloti va bola o'z joyida — hech narsa ko'chmadi, o'chmadi.
    expect(
      ctx.items.filter((i) => i.order_id === '900').map((i) => i.quantity),
    ).toEqual([1]);
    expect(ctx.svc.removeOrderFromSearch).not.toHaveBeenCalled();
    expect(ctx.svc.voidOpenExtraCostApprovals).not.toHaveBeenCalled();
  });

  it('jo‘natilmagan qoldiq avvalgidek qo‘shiladi (tarix tekshiruvi to‘smaydi)', async () => {
    const ctx = setup(
      [
        {
          id: 'p1',
          order_id: '900',
          product_id: '41',
          product_name: 'Quloqchin',
          quantity: 1,
        },
      ],
      [
        {
          id: 'c1',
          order_id: '901',
          product_id: '41',
          product_name: 'Quloqchin',
          quantity: 2,
        },
      ],
    );
    const merged = await ctx.svc.mergePartialChildrenBack(
      ctx.manager,
      ctx.parent,
      REQUESTER,
    );

    expect(merged).toBe(1);
    expect(
      ctx.items.filter((i) => i.order_id === '900').map((i) => i.quantity),
    ).toEqual([3]);
  });

  it('nom katta-kichik harfi farqli qatorlar alohida qoladi', async () => {
    const ctx = setup(
      [
        {
          id: '1',
          order_id: '900',
          product_id: null,
          product_name: 'iPhone',
          quantity: 0,
        },
        {
          id: '2',
          order_id: '900',
          product_id: null,
          product_name: 'IPHONE',
          quantity: 0,
        },
      ],
      [
        {
          id: '3',
          order_id: '901',
          product_id: null,
          product_name: 'iPhone',
          quantity: 1,
        },
      ],
    );
    await ctx.svc.mergePartialChildrenBack(ctx.manager, ctx.parent, REQUESTER);
    expect(
      ctx.items
        .filter((i) => i.order_id === '900')
        .map((i) => [i.product_name, i.quantity]),
    ).toEqual([
      ['iPhone', 1],
      ['IPHONE', 0],
    ]);
  });
});
