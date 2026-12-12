/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
import { RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { In, Not } from 'typeorm';
import { Order_status, Post_status, Roles, Where_deliver } from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';
import {
  hasHqTransferViewerRole,
  hqTransferListClause,
  isHqSentTransferPost,
} from './post-scope/hq-transfer-scope';

/**
 * Ega 2026-12-11 («Ikkalasi ham», pochta cheki — B qism): HQ registratori va
 * HQ menejeri HQ jo'natgan filial o'tkazmalarini «Eski» ro'yxatda ko'radi va
 * ochadi (chekni qayta chiqarish). Doira faqat shu bilan kengayadi.
 *
 * | So'rovchi                  | HQ o'tkazmasi (sent/received) | Boshqa filialning o'z pochtasi |
 * |----------------------------|-------------------------------|--------------------------------|
 * | HQ registrator / menejer   | ko'radi, ochadi (YANGI)       | yo'q (403)                     |
 * | HQ filial (BRANCH) roli    | yo'q (avvalgidek)             | yo'q                           |
 * | Boshqa filial registratori | faqat o'ziga kelgani          | faqat o'ziniki                 |
 */

const HQ = '1';
const BRANCH = '7';
const OTHER_BRANCH = '20';

type Row = Record<string, unknown>;

const hqRegistrator = { id: '9', roles: [Roles.REGISTRATOR], branch_id: HQ };
const hqManager = { id: '12', roles: [Roles.MANAGER], branch_id: HQ };
const hqBranchUser = { id: '13', roles: [Roles.BRANCH], branch_id: HQ };
const otherRegistrator = {
  id: '605',
  roles: [Roles.REGISTRATOR],
  branch_id: OTHER_BRANCH,
};

const operatorValue = (value: unknown) =>
  (value as { _type: string; _value: unknown })?._type
    ? {
        type: (value as { _type: string })._type,
        value: (value as { _value: unknown })._value,
      }
    : value;

const branchClientWithHq = (hq: 'up' | 'down' = 'up') => ({
  send: jest.fn((pattern: { cmd: string }) => {
    if (pattern.cmd === 'branch.find_hq') {
      return hq === 'up'
        ? of({ data: { id: HQ } })
        : throwError(() => new Error('branch-service down'));
    }
    return of({ data: null });
  }),
});

describe('hq-transfer-scope — toza qoidalar', () => {
  it('rol: faqat registrator va menejer', () => {
    expect(hasHqTransferViewerRole([Roles.REGISTRATOR])).toBe(true);
    expect(hasHqTransferViewerRole(['MANAGER'])).toBe(true);
    expect(hasHqTransferViewerRole([Roles.BRANCH])).toBe(false);
    expect(hasHqTransferViewerRole([Roles.COURIER])).toBe(false);
    expect(hasHqTransferViewerRole([])).toBe(false);
    expect(hasHqTransferViewerRole(undefined)).toBe(false);
  });

  it("pochta: kuryersiz va sent/received — HQ o'tkazmasi", () => {
    expect(
      isHqSentTransferPost({ courier_id: '0', status: Post_status.SENT }),
    ).toBe(true);
    expect(
      isHqSentTransferPost({ courier_id: '', status: Post_status.RECEIVED }),
    ).toBe(true);
    expect(
      isHqSentTransferPost({ courier_id: '0', status: Post_status.NEW }),
    ).toBe(false);
    expect(
      isHqSentTransferPost({ courier_id: '0', status: Post_status.CANCELED }),
    ).toBe(false);
    expect(
      isHqSentTransferPost({ courier_id: '55', status: Post_status.SENT }),
    ).toBe(false);
  });

  it("ro'yxat tarmog'i: o'z filiali olib tashlanadi, kuryer '0' va holat oxirida", () => {
    const clause = hqTransferListClause(
      {
        branch_id: HQ,
        status: Not(Post_status.NEW),
        region_id: '9',
      },
      '',
    );
    expect(clause).not.toBeNull();
    expect(clause).not.toHaveProperty('branch_id');
    expect(clause?.region_id).toBe('9');
    expect(clause?.courier_id).toBe('0');
    expect(operatorValue(clause?.status)).toEqual(
      operatorValue(In([Post_status.SENT, Post_status.RECEIVED])),
    );
  });

  it("holat filtri: o'tkazma holati — o'sha holat; boshqasi — tarmoq yo'q", () => {
    expect(
      hqTransferListClause({ branch_id: HQ }, Post_status.RECEIVED)?.status,
    ).toBe(Post_status.RECEIVED);
    expect(hqTransferListClause({ branch_id: HQ }, Post_status.NEW)).toBeNull();
    expect(
      hqTransferListClause({ branch_id: HQ }, Post_status.CANCELED),
    ).toBeNull();
  });

  it("kuryer filtri — tarmoq yo'q (boshqa kuryer pochtasi ochilib qolmasin)", () => {
    expect(
      hqTransferListClause({ branch_id: HQ, courier_id: '55' }, ''),
    ).toBeNull();
  });
});

describe("findAllPosts — HQ xodimi HQ o'tkazmalarini ham ko'radi", () => {
  type FindAndCountArgs = {
    where: Row | Row[];
    skip: number;
    take: number;
  };

  const build = (hq: 'up' | 'down' = 'up') => {
    const totalsQb = {
      setFindOptions: jest.fn(),
      select: jest.fn(),
      addSelect: jest.fn(),
      getRawOne: jest.fn(() =>
        Promise.resolve({ orders_total: '0', amount_total: '0' }),
      ),
    };
    for (const key of ['setFindOptions', 'select', 'addSelect'] as const) {
      totalsQb[key].mockReturnValue(totalsQb);
    }
    const postRepo = {
      findAndCount: jest.fn((): Promise<[unknown[], number]> =>
        Promise.resolve([[], 0]),
      ),
      find: jest.fn(() => Promise.resolve([])),
      createQueryBuilder: jest.fn(() => totalsQb),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      { send: jest.fn(() => of({ data: [] })) } as any,
      branchClientWithHq(hq) as any,
      { send: jest.fn(() => of({})) } as any,
      { send: jest.fn(() => of({})) } as any,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
    );
    const lastWhere = () =>
      (
        postRepo.findAndCount.mock.calls.at(-1) as unknown as [FindAndCountArgs]
      )[0].where;
    return { service, lastWhere };
  };

  it.each([
    ['registrator', hqRegistrator],
    ['menejer', hqManager],
  ])(
    "HQ %s: o'z filiali + HQ o'tkazmalari (manzil — istalgan filial)",
    async (_label, requester) => {
      const { service, lastWhere } = build();
      await service.findAllPosts(1, 8, { region_id: '9' }, requester);
      const where = lastWhere() as Row[];
      expect(Array.isArray(where)).toBe(true);
      expect(where).toHaveLength(2);
      expect(where[0].branch_id).toBe(HQ);
      expect(where[0].region_id).toBe('9');
      expect(where[1]).not.toHaveProperty('branch_id');
      expect(where[1].region_id).toBe('9');
      expect(where[1].courier_id).toBe('0');
      expect(operatorValue(where[1].status)).toEqual(
        operatorValue(In([Post_status.SENT, Post_status.RECEIVED])),
      );
    },
  );

  it("boshqa filial registratori — faqat o'z filiali (o'zgarmagan)", async () => {
    const { service, lastWhere } = build();
    await service.findAllPosts(1, 8, {}, otherRegistrator);
    const where = lastWhere() as Row;
    expect(Array.isArray(where)).toBe(false);
    expect(where.branch_id).toBe(OTHER_BRANCH);
  });

  it("HQ filial (BRANCH) roli — tarmoq qo'shilmaydi", async () => {
    const { service, lastWhere } = build();
    await service.findAllPosts(1, 8, {}, hqBranchUser);
    expect(Array.isArray(lastWhere())).toBe(false);
  });

  it("HQ registrator + kuryer filtri yoki «new» holati — tarmoq yo'q", async () => {
    const { service, lastWhere } = build();
    await service.findAllPosts(1, 8, { courier_id: '55' }, hqRegistrator);
    expect(Array.isArray(lastWhere())).toBe(false);
    await service.findAllPosts(1, 8, { status: 'new' }, hqRegistrator);
    expect(Array.isArray(lastWhere())).toBe(false);
  });

  it("HQ registrator + «received» holati — o'tkazma tarmog'i shu holat bilan", async () => {
    const { service, lastWhere } = build();
    await service.findAllPosts(1, 8, { status: 'received' }, hqRegistrator);
    const where = lastWhere() as Row[];
    expect(where).toHaveLength(2);
    expect(where[0]).toEqual(
      expect.objectContaining({ branch_id: HQ, status: 'received' }),
    );
    expect(where[1]).toEqual(
      expect.objectContaining({ courier_id: '0', status: 'received' }),
    );
  });

  it('HQ aniqlanmasa — doira kengaymaydi, ro‘yxat baribir qaytadi', async () => {
    const { service, lastWhere } = build('down');
    const res: any = await service.findAllPosts(1, 8, {}, hqRegistrator);
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(lastWhere())).toBe(false);
  });
});

describe("getPostOrders / findPostById — HQ xodimi HQ o'tkazmasini ochadi", () => {
  const transferPost = (over: Row = {}): Row => ({
    id: '600',
    status: Post_status.SENT,
    courier_id: '0',
    branch_id: BRANCH,
    region_id: '9',
    region: { id: '9', name: 'Xorazm' },
    qr_code_token: 'POST-600',
    order_quantity: 1,
    post_total_price: 110_000,
    createdAt: new Date('2026-12-11T10:00:00.000Z'),
    ...over,
  });

  const transferOrders: Row[] = [
    {
      id: '509',
      post_id: '600',
      canceled_post_id: null,
      status: Order_status.ON_THE_ROAD,
      where_deliver: Where_deliver.CENTER,
      total_price: 110_000,
      branch_id: BRANCH,
      holder_branch_id: BRANCH,
    },
  ];

  const makeService = (post: Row, scopedBranchId: string | null) => {
    const postRepo = {
      findOne: jest.fn(({ where }: { where: { id?: string } }) =>
        Promise.resolve(
          String(where?.id) === String(post.id) ? { ...post } : null,
        ),
      ),
      save: jest.fn((row: Row) => Promise.resolve(row)),
    };
    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      {
        send: jest.fn((pattern: { cmd: string }) =>
          pattern.cmd === 'order.post_membership.find'
            ? of({ statusCode: 200, data: [] })
            : of({ data: [] }),
        ),
      } as any,
      branchClientWithHq() as any,
      { send: jest.fn(() => of({ data: [] })) } as any,
      { send: jest.fn(() => of({})) } as any,
      { log: jest.fn(), logChange: jest.fn() } as any,
    );
    jest
      .spyOn(service as any, 'resolveScopedBranchId')
      .mockResolvedValue(scopedBranchId);
    jest
      .spyOn(service as any, 'findOrders')
      .mockImplementation(((query: Row) =>
        Promise.resolve(
          query.post_id
            ? transferOrders.filter(
                (order) => String(order.post_id) === String(query.post_id),
              )
            : [],
        )) as never);
    return { service, postRepo };
  };

  const forbiddenOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(RpcException);
      return (error as RpcException).getError() as { statusCode: number };
    }
    throw new Error('RpcException kutilgan edi');
  };

  it.each([
    ['registrator', hqRegistrator],
    ['menejer', hqManager],
  ])(
    "HQ %s: jo'natilgan (sent) o'tkazmani ochadi, branch_id o'zgarmaydi",
    async (_label, requester) => {
      const { service, postRepo } = makeService(transferPost(), HQ);
      const res: any = await service.getPostOrders('600', requester, {
        withSenderBranch: true,
      });
      expect(res.statusCode).toBe(200);
      expect(res.data.post).toEqual(
        expect.objectContaining({
          id: '600',
          branch_id: BRANCH,
          qr_code_token: 'POST-600',
        }),
      );
      expect(res.data.allOrdersByPostId).toHaveLength(1);
      expect(postRepo.save).not.toHaveBeenCalled();
    },
  );

  it("HQ registrator: qabul qilingan (received) o'tkazma ham", async () => {
    const { service } = makeService(
      transferPost({ status: Post_status.RECEIVED }),
      HQ,
    );
    const res: any = await service.getPostOrders('600', hqRegistrator, {
      view: 'current',
    });
    expect(res.statusCode).toBe(200);
  });

  it("boshqa filial registratori — o'ziga kelmagan o'tkazma 403 (o'zgarmagan)", async () => {
    const { service } = makeService(transferPost(), OTHER_BRANCH);
    expect(
      (await forbiddenOf(service.getPostOrders('600', otherRegistrator)))
        .statusCode,
    ).toBe(403);
  });

  it("HQ filial (BRANCH) roli — 403 (o'zgarmagan)", async () => {
    const { service } = makeService(transferPost(), HQ);
    expect(
      (await forbiddenOf(service.getPostOrders('600', hqBranchUser)))
        .statusCode,
    ).toBe(403);
  });

  it('HQ registrator: boshqa filialning kuryerli pochtasi — 403', async () => {
    const { service } = makeService(transferPost({ courier_id: '55' }), HQ);
    expect(
      (await forbiddenOf(service.getPostOrders('600', hqRegistrator)))
        .statusCode,
    ).toBe(403);
  });

  it('HQ registrator: boshqa filialning yangi (new) pochtasi — 403', async () => {
    const { service } = makeService(
      transferPost({ status: Post_status.NEW }),
      HQ,
    );
    expect(
      (await forbiddenOf(service.getPostOrders('600', hqRegistrator)))
        .statusCode,
    ).toBe(403);
  });

  it('GET /post/:id (findPostById) — HQ registrator ochadi, boshqa filial 403', async () => {
    const hq = makeService(transferPost(), HQ);
    const res: any = await hq.service.findPostById('600', hqRegistrator);
    expect(res.statusCode).toBe(200);
    expect(hq.postRepo.save).not.toHaveBeenCalled();

    const other = makeService(transferPost(), OTHER_BRANCH);
    expect(
      (await forbiddenOf(other.service.findPostById('600', otherRegistrator)))
        .statusCode,
    ).toBe(403);
  });
});
