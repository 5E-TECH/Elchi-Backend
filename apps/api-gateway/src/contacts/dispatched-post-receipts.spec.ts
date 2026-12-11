import 'reflect-metadata';
import { of, throwError } from 'rxjs';
import { BranchGatewayController } from '../branch-gateway.controller';
import { BranchContactLoader } from './branch-contact';
import { withDispatchedPostReceipts } from './dispatched-post-receipts';
import { withPostRecipientBranch } from './post-recipient-branch';

/**
 * Ega 2026-12-11 («Ikkalasi ham», pochta cheki):
 *  A — `POST branches/posts/:postId/dispatch` javobida `destination_posts`
 *      (chek ma'lumoti, summasiz) — FE «Pochta cheki»ni darhol chiqaradi;
 *  B — HQ menejeri HQ jo'natgan o'tkazmaning qabul qiluvchisini ko'radi.
 */

const HQ = '1';
const DEST = '7';

const contact = {
  id: DEST,
  name: 'TEST Claude E Filial',
  phone_number: null,
  manager: { id: '700', name: 'Sardor Karimov', phone_number: '+998901234567' },
};

/** branch.contact va branch.find_hq javoblari. */
const branchClient = (hqId: string | null = HQ) => ({
  send: jest.fn((pattern: { cmd: string }) => {
    if (pattern.cmd === 'branch.find_hq') {
      return hqId === null
        ? throwError(() => new Error('branch-service down'))
        : of({ statusCode: 200, data: { id: hqId, name: 'HQ Toshkent' } });
    }
    return of({ statusCode: 200, data: contact });
  }),
});

const detailPost = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'sent',
  courier_id: '0',
  courier: null,
  qr_code_token: `POST-${id}`,
  order_quantity: 3,
  post_total_price: 330000,
  branch_id: DEST,
  branch: { id: HQ, name: 'HQ Toshkent' },
  region_id: '9',
  region: { id: '9', name: 'Xorazm' },
  createdAt: '2026-12-11T10:30:00.000Z',
  ...overrides,
});

const ordersByPost = (post: Record<string, unknown>, count: number) => ({
  statusCode: 200,
  data: {
    allOrdersByPostId: Array.from({ length: count }, (_, index) => ({
      id: String(500 + index),
      total_price: 110000,
    })),
    homeOrders: { homeOrders: 0, homeOrdersTotalPrice: 0 },
    centerOrders: { centerOrders: count, centerOrdersTotalPrice: 330000 },
    post,
  },
});

type DispatchBody = {
  statusCode: number;
  message: string;
  data: Record<string, unknown> & {
    moved_order_ids: string[];
    destination_posts?: Array<Record<string, unknown>>;
  };
};

const dispatchResponse = (ids: unknown): DispatchBody => ({
  statusCode: 200,
  message: 'Post HQ dan branchga muvaffaqiyatli dispatch qilindi',
  data: {
    source_branch_id: HQ,
    destination_branch_id: DEST,
    post_id: '73',
    moved_orders_count: 1,
    moved_order_ids: ['509'],
    post_deleted: false,
    destination_post_ids: ids,
  },
});

const hqRegistrator = { sub: '9', roles: ['registrator'], branch_id: HQ };

describe('A — withDispatchedPostReceipts (dispatch javobi)', () => {
  it("manzil pochta: chek ma'lumoti, qabul qiluvchi menejer bilan, summasiz", async () => {
    const logistics = {
      send: jest.fn(() => of(ordersByPost(detailPost('160'), 3))),
    };
    const branch = branchClient();
    const out = await withDispatchedPostReceipts(
      dispatchResponse(['160']),
      hqRegistrator,
      {
        logisticsClient: logistics as never,
        loader: new BranchContactLoader(branch as never),
      },
    );

    expect(out.data.destination_posts).toEqual([
      {
        id: '160',
        status: 'sent',
        courier_id: '0',
        courier: null,
        qr_code_token: 'POST-160',
        branch_id: DEST,
        branch: { id: HQ, name: 'HQ Toshkent' },
        region_id: '9',
        region: { id: '9', name: 'Xorazm' },
        createdAt: '2026-12-11T10:30:00.000Z',
        orders_count: 3,
        recipient_branch: contact,
      },
    ]);
    // Eski maydonlar joyida, pul maydoni chek ma'lumotida yo'q.
    expect(out.data.moved_order_ids).toEqual(['509']);
    expect(JSON.stringify(out.data.destination_posts)).not.toContain(
      'post_total_price',
    );
    // Detal bilan AYNI manba va so'rovchi (jo'natuvchining o'zi).
    expect(logistics.send).toHaveBeenCalledWith(
      { cmd: 'logistics.post.orders_by_post' },
      {
        id: '160',
        requester: { id: '9', roles: ['registrator'], branch_id: HQ },
        with_sender_branch: true,
        view: 'current',
      },
    );
  });

  it("bir pochta o'qilmasa — u ro'yxatda yo'q, qolgani bor, javob muvaffaqiyatli", async () => {
    const logistics = {
      send: jest.fn((_pattern: unknown, payload: { id: string }) =>
        payload.id === '161'
          ? throwError(() => new Error('timeout'))
          : of(ordersByPost(detailPost(payload.id), 1)),
      ),
    };
    const out = await withDispatchedPostReceipts(
      dispatchResponse(['160', '161', '160', 'abc']),
      hqRegistrator,
      {
        logisticsClient: logistics as never,
        loader: new BranchContactLoader(branchClient() as never),
      },
    );
    expect(out.statusCode).toBe(200);
    expect((out.data.destination_posts ?? []).map((post) => post.id)).toEqual([
      '160',
    ]);
    // Takror va raqam bo'lmagan id so'ralmaydi.
    expect(logistics.send).toHaveBeenCalledTimes(2);
  });

  it("`destination_post_ids` yo'q (eski branch-service) — javob o'zgarmaydi", async () => {
    const logistics = { send: jest.fn() };
    const payload = dispatchResponse(undefined);
    const out = await withDispatchedPostReceipts(payload, hqRegistrator, {
      logisticsClient: logistics as never,
      loader: new BranchContactLoader(branchClient() as never),
    });
    expect(out).toBe(payload);
    expect(logistics.send).not.toHaveBeenCalled();
  });

  it("logistics klienti yo'q — bo'sh `destination_posts`", async () => {
    const out = await withDispatchedPostReceipts(
      dispatchResponse(['160']),
      hqRegistrator,
      { loader: new BranchContactLoader(branchClient() as never) },
    );
    expect(out.data.destination_posts).toEqual([]);
  });
});

describe('B — HQ menejeri qabul qiluvchini ko‘radi (withPostRecipientBranch)', () => {
  const payload = () => ({
    statusCode: 200,
    data: { post: detailPost('160') },
  });

  it("HQ menejeri — HQ o'tkazmasida qabul qiluvchi filial va menejeri", async () => {
    const out = await withPostRecipientBranch(
      payload(),
      { roles: ['manager'], branch_id: HQ },
      new BranchContactLoader(branchClient() as never),
    );
    expect(out.data.post).toMatchObject({ recipient_branch: contact });
  });

  it('boshqa filial menejeri — null (o‘zgarmagan)', async () => {
    const out = await withPostRecipientBranch(
      payload(),
      { roles: ['manager'], branch_id: '20' },
      new BranchContactLoader(branchClient() as never),
    );
    expect(out.data.post).toMatchObject({ recipient_branch: null });
  });

  it('HQ filial (BRANCH) roli — null (o‘zgarmagan)', async () => {
    const out = await withPostRecipientBranch(
      payload(),
      { roles: ['branch'], branch_id: HQ },
      new BranchContactLoader(branchClient() as never),
    );
    expect(out.data.post).toMatchObject({ recipient_branch: null });
  });

  it('HQ aniqlanmasa — null, javob buzilmaydi', async () => {
    const out = await withPostRecipientBranch(
      payload(),
      { roles: ['manager'], branch_id: HQ },
      new BranchContactLoader(branchClient(null) as never),
    );
    expect(out.data.post).toMatchObject({ recipient_branch: null });
  });

  it('HQ id 60 s keshlanadi; xato keshlanmaydi', async () => {
    const client = branchClient();
    const loader = new BranchContactLoader(client as never);
    let now = 1_000;
    loader.now = () => now;
    const findHqCalls = () =>
      client.send.mock.calls.filter(
        ([pattern]) => pattern.cmd === 'branch.find_hq',
      ).length;

    await expect(loader.isHqBranch('001')).resolves.toBe(true);
    await expect(loader.isHqBranch(DEST)).resolves.toBe(false);
    expect(findHqCalls()).toBe(1);
    now += 60_001;
    await loader.isHqBranch(HQ);
    expect(findHqCalls()).toBe(2);

    const down = new BranchContactLoader(branchClient(null) as never);
    await expect(down.isHqBranch(HQ)).resolves.toBe(false);
    await expect(down.isHqBranch(HQ)).resolves.toBe(false);
    await expect(down.isHqBranch('abc')).resolves.toBe(false);
  });
});

describe('A — POST branches/posts/:postId/dispatch (kontroller)', () => {
  it("jo'natgach javobda `destination_posts` (HQ registrator)", async () => {
    const branch = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'branch.user.find_by_user') {
          return of({ data: { branch_id: HQ } });
        }
        if (pattern.cmd === 'branch.post.dispatch') {
          return of(dispatchResponse(['160']));
        }
        if (pattern.cmd === 'branch.find_hq') {
          return of({ data: { id: HQ } });
        }
        return of({ statusCode: 200, data: contact });
      }),
    };
    const logistics = {
      send: jest.fn(() => of(ordersByPost(detailPost('160'), 1))),
    };
    const controller = new BranchGatewayController(
      branch as never,
      undefined,
      undefined,
      logistics as never,
    );

    const res = (await controller.dispatchPostToBranch('73', DEST, ['509'], {
      user: hqRegistrator,
    })) as DispatchBody;

    expect(branch.send).toHaveBeenCalledWith(
      { cmd: 'branch.post.dispatch' },
      expect.objectContaining({
        source_branch_id: HQ,
        post_id: '73',
        destination_branch_id: DEST,
        order_ids: ['509'],
      }),
    );
    expect(res.data.moved_order_ids).toEqual(['509']);
    expect(res.data.destination_posts).toEqual([
      expect.objectContaining({
        id: '160',
        qr_code_token: 'POST-160',
        orders_count: 1,
        recipient_branch: contact,
      }),
    ]);
  });
});
