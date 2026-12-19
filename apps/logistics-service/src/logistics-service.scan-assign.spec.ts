import { RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { LogisticsServiceService } from './logistics-service.service';
import { Order_status, Post_status, startOfTashkentDay } from '@app/common';

describe('LogisticsServiceService scanAssignOrder', () => {
  function setup(options?: {
    order?: Record<string, unknown>;
    branchId?: string;
    openPost?: Record<string, unknown> | null;
    linkedPost?: Record<string, unknown> | null;
    orderLookupError?: unknown;
    // P1b — skan bilan avtomatik filial qabuli
    receiveByScan?: { received?: boolean; reason?: string } | 'throw';
    orderAfterReceive?: Record<string, unknown>;
    // ITEM 5 — kuryer filialining turi (`branch.user.find_by_user` → branch.type)
    branchType?: string;
    hqBranchId?: string;
    // `branch` qatori javobda yo'q (eski javob / o'chirilgan filial) → find_hq zaxirasi
    omitBranch?: boolean;
    findHqError?: boolean;
    // Tuman qamrovi: kuryer filialining viloyati (odatiy '1' = buyurtma viloyati)
    branchRegionId?: string | null;
    // `order.find_all` — eski pochtada kuryer qo'lida qolgan buyurtmalar
    heldOrders?: Array<Record<string, unknown>>;
  }) {
    const order = {
      id: '101',
      branch_id: '10',
      status: Order_status.RECEIVED,
      courier_id: null,
      post_id: null,
      total_price: 120000,
      region_id: '1',
      ...options?.order,
    };

    // P1b: qabuldan KEYIN buyurtma yangi holatda o'qilishi kerak (filial+status
    // o'zgaradi). Shuning uchun `order.find_by_qr` qabuldan keyin boshqa obyekt
    // qaytaradi — real oqimni aynan shu simulyatsiya qiladi.
    let scanReceiveDone = false;

    const orderClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'order.find_all') {
          return of({ data: { data: options?.heldOrders ?? [] } });
        }
        if (pattern.cmd === 'order.find_by_qr') {
          if (options?.orderLookupError) {
            return throwError(() => options.orderLookupError);
          }
          if (scanReceiveDone && options?.orderAfterReceive) {
            return of({ data: { ...order, ...options.orderAfterReceive } });
          }
          return of({ data: order });
        }
        if (pattern.cmd === 'order.transfer_batch.receive_one_by_scan') {
          if (options?.receiveByScan === 'throw') {
            return throwError(
              () =>
                new RpcException({
                  statusCode: 400,
                  message:
                    "Paket hali jo'natilmagan — posilka filialga yetib kelmagan",
                }),
            );
          }
          const payload = options?.receiveByScan ?? { received: false };
          // Tranzit ham posilkani filialga qabul qiladi (NEW) — anKpzwxk.
          if (payload.received || payload.reason === 'transit') {
            scanReceiveDone = true;
          }
          return of({ data: payload });
        }
        if (pattern.cmd === 'order.update') {
          return of({ ok: true });
        }
        return of({});
      }),
    };

    // Buyruq bo'yicha yo'naltiriladi: `branch.find_hq` zaxirasi javob bermasa,
    // har bir skan 404 'Bosh ofis topilmadi' bilan yiqilardi.
    const branchClient = {
      send: jest.fn((pattern: { cmd: string }) => {
        if (pattern.cmd === 'branch.find_hq') {
          if (options?.findHqError) {
            return throwError(() => new Error('branch-service down'));
          }
          return of({ data: { id: options?.hqBranchId ?? '1' } });
        }
        const branchId = options?.branchId ?? '10';
        const branchRegionId =
          options?.branchRegionId === undefined ? '1' : options.branchRegionId;
        if (pattern.cmd === 'branch.find_by_id') {
          // Javobda branch qatori bo'lmasa — tuman qamrovi zaxirasi.
          return of({
            data: {
              id: branchId,
              type: options?.branchType ?? 'REGIONAL',
              region_id: branchRegionId,
              status: 'active',
            },
          });
        }
        return of({
          data: {
            branch_id: branchId,
            ...(options?.omitBranch
              ? {}
              : {
                  branch: {
                    id: branchId,
                    type: options?.branchType ?? 'REGIONAL',
                    region_id: branchRegionId,
                  },
                }),
          },
        });
      }),
    };

    const postUpdateQb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    const postRepo = {
      // Post hisoblagichi (order_quantity) atomik UPDATE query orqali yangilanadi.
      createQueryBuilder: jest.fn(() => postUpdateQb),
      findOne: jest.fn(
        (query: {
          where?: { id?: string; courier_id?: string; status?: Post_status };
        }) => {
          if (query?.where?.id && options?.linkedPost !== undefined) {
            // Haqiqiy so'rov kabi: `courier_id` berilsa, boshqa kuryerning
            // pochtasi (masalan hudud NEW pochtasi, courier '0') topilmaydi.
            const linkedCourierId = (
              options.linkedPost as { courier_id?: string } | null
            )?.courier_id;
            if (
              query.where.courier_id !== undefined &&
              query.where.courier_id !== linkedCourierId
            ) {
              return Promise.resolve(null);
            }
            return Promise.resolve(options.linkedPost);
          }
          if (query?.where?.status === Post_status.SENT) {
            return Promise.resolve(
              options?.openPost === undefined
                ? {
                    id: 'p-open',
                    courier_id: 'c1',
                    status: Post_status.SENT,
                    order_quantity: 2,
                    post_total_price: 200000,
                  }
                : options.openPost,
            );
          }
          return Promise.resolve(null);
        },
      ),
      create: jest.fn((payload: Record<string, unknown>) => payload),
      save: jest.fn((entity: Record<string, unknown>) =>
        Promise.resolve({
          ...entity,
          id: String((entity.id as string | number | undefined) ?? 'p-new'),
        }),
      ),
    };

    const activityLog = {
      log: jest.fn().mockResolvedValue(undefined),
      logChange: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({
        items: [],
        meta: { page: 1, limit: 50, total: 0, totalPages: 1 },
      }),
      findByEntity: jest.fn().mockResolvedValue([]),
      findByUser: jest.fn().mockResolvedValue([]),
    };

    const service = new LogisticsServiceService(
      postRepo as any,
      {} as any,
      {} as any,
      orderClient as any,
      branchClient as any,
      { send: jest.fn(() => of({})) } as any,
      { send: jest.fn(() => of({})) } as any,
      activityLog as any,
    );

    return {
      service,
      orderClient,
      branchClient,
      postRepo,
      postUpdateQb,
      activityLog,
    };
  }

  async function expectRpcStatus(
    promise: Promise<unknown>,
    expectedStatus: number,
    expectedMessagePart?: string,
  ) {
    try {
      await promise;
      throw new Error('Expected RpcException');
    } catch (error) {
      expect(error).toBeInstanceOf(RpcException);
      const payload = (error as RpcException).getError() as {
        statusCode?: number;
        message?: string;
      };
      expect(payload?.statusCode).toBe(expectedStatus);
      if (expectedMessagePart) {
        expect(String(payload?.message ?? '')).toContain(expectedMessagePart);
      }
    }
  }

  it('assigns order to courier and reuses existing open post', async () => {
    const { service, orderClient, postUpdateQb } = setup();

    const result: any = await service.scanAssignOrder(
      { id: 'c1', roles: ['courier'] },
      { qr_token: 'ORD-abc123' },
    );

    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.find_by_qr' },
      { token: 'ORD-abc123' },
    );
    expect(orderClient.send).toHaveBeenCalledWith(
      { cmd: 'order.update' },
      expect.objectContaining({
        id: '101',
        dto: expect.objectContaining({
          courier_id: 'c1',
          // COURIER-SCAN: skan = qabul — darhol WAITING (ON_THE_ROAD emas).
          status: Order_status.WAITING,
          post_id: 'p-open',
        }),
      }),
    );
    // Reused 'p-open' postning hisoblagichi atomik UPDATE query bilan oshiriladi.
    expect(postUpdateQb.where).toHaveBeenCalledWith('id = :id', {
      id: 'p-open',
    });
    expect(postUpdateQb.execute).toHaveBeenCalled();
    expect(result.data.idempotent).toBe(false);
    expect(result.data.post_created).toBe(false);
  });

  describe('har kun — alohida pochta (Toshkent kuni)', () => {
    const yesterday = () => new Date(Date.now() - 36 * 60 * 60 * 1000);
    const postIdOfUpdate = (orderClient: { send: jest.Mock }) =>
      orderClient.send.mock.calls
        .filter(([pattern]) => pattern.cmd === 'order.update')
        .map(([, payload]) => payload?.dto?.post_id)
        .find(Boolean);

    it('ochiq pochta faqat bugungisi izlanadi (createdAt >= Toshkent kuni boshi)', async () => {
      const { service, postRepo } = setup();
      await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );
      const sentLookup = postRepo.findOne.mock.calls
        .map(([query]) => query?.where)
        .find((where) => where?.status === Post_status.SENT);
      expect(sentLookup?.createdAt?.type).toBe('moreThanOrEqual');
      expect(sentLookup?.createdAt?.value).toEqual(
        startOfTashkentDay(new Date()),
      );
    });

    it('kechagi SENT pochtadagi buyurtma bugungi pochtaga tushadi', async () => {
      const { service, orderClient } = setup({
        order: { post_id: 'p-old' },
        linkedPost: {
          id: 'p-old',
          courier_id: 'c1',
          status: Post_status.SENT,
          createdAt: yesterday(),
        },
      });
      await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );
      expect(postIdOfUpdate(orderClient)).toBe('p-open');
    });

    it('kechagi pochta bo‘shasa — hisobidan ayiriladi va yopiladi (RECEIVED)', async () => {
      const { service, postRepo, postUpdateQb } = setup({
        order: { post_id: 'p-old', total_price: 50000 },
        linkedPost: {
          id: 'p-old',
          courier_id: 'c1',
          status: Post_status.SENT,
          createdAt: yesterday(),
        },
      });
      await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );
      expect(postUpdateQb.where).toHaveBeenCalledWith('id = :id', {
        id: 'p-old',
      });
      expect(postRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'p-old', status: Post_status.RECEIVED }),
      );
    });

    it('kechagi pochtada mijozni kutayotgan buyurtma qolsa — pochta ochiq qoladi', async () => {
      const { service, postRepo } = setup({
        order: { post_id: 'p-old' },
        linkedPost: {
          id: 'p-old',
          courier_id: 'c1',
          status: Post_status.SENT,
          createdAt: yesterday(),
        },
        heldOrders: [
          {
            id: '205',
            status: Order_status.WAITING_CUSTOMER,
            post_id: 'p-old',
          },
        ],
      });
      await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );
      expect(postRepo.save).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: 'p-old', status: Post_status.RECEIVED }),
      );
    });

    it('bugungi o‘z pochtasi qayta ishlatiladi', async () => {
      const { service, orderClient } = setup({
        order: { post_id: 'p-old' },
        linkedPost: {
          id: 'p-old',
          courier_id: 'c1',
          status: Post_status.SENT,
          createdAt: new Date(),
        },
      });
      await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );
      expect(postIdOfUpdate(orderClient)).toBe('p-old');
    });

    // COURIER-SCAN: bugungi yopilgan (RECEIVED) o'z pochtasi — kunning
    // pochtasi: buyurtma unda qoladi, pochta qayta SENT ga ochilmaydi.
    it('bugungi yopilgan (RECEIVED) o‘z pochtasi qayta ochilmaydi — buyurtma unda qoladi', async () => {
      const { service, orderClient, postRepo } = setup({
        order: { post_id: 'p-old' },
        linkedPost: {
          id: 'p-old',
          courier_id: 'c1',
          status: Post_status.RECEIVED,
          createdAt: new Date(),
        },
      });
      await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );
      expect(postIdOfUpdate(orderClient)).toBe('p-old');
      expect(postRepo.save).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: 'p-old', status: Post_status.SENT }),
      );
    });

    it('kechagi yopilgan (RECEIVED) pochta qayta ishlatilmaydi', async () => {
      const { service, orderClient } = setup({
        order: { post_id: 'p-old' },
        linkedPost: {
          id: 'p-old',
          courier_id: 'c1',
          status: Post_status.RECEIVED,
          createdAt: yesterday(),
        },
      });
      await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );
      expect(postIdOfUpdate(orderClient)).toBe('p-open');
    });
  });

  it('creates new post when courier has no open post', async () => {
    const { service, postRepo } = setup({ openPost: null });

    const result: any = await service.scanAssignOrder(
      { id: 'c1', roles: ['courier'] },
      { qr_token: 'ORD-abc123' },
    );

    // COURIER-SCAN: skan bilan olingan posilka qo'lda — yangi kuryer pochtasi
    // darhol RECEIVED («qabul qilinadigan» bo'sh SENT pochta yaratilmaydi).
    expect(postRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        courier_id: 'c1',
        status: Post_status.RECEIVED,
      }),
    );
    expect(postRepo.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: Post_status.SENT }),
    );
    expect(result.data.post_created).toBe(true);
    expect(result.data.post_id).toBe('p-new');
  });

  it('returns 403 when order belongs to another branch', async () => {
    const { service } = setup({ branchId: '99' });

    await expectRpcStatus(
      service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      ),
      403,
      'Boshqa filial buyurtmasi — qabul qila olmaysiz',
    );
  });

  it('preserves downstream QR lookup errors', async () => {
    const { service } = setup({
      orderLookupError: new RpcException({
        statusCode: 500,
        message: 'Order service failed',
      }),
    });

    await expectRpcStatus(
      service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      ),
      500,
      'Order service failed',
    );
  });

  it('returns error when order status is not NEW/RECEIVED', async () => {
    const { service } = setup({
      order: { status: Order_status.SOLD },
    });

    await expectRpcStatus(
      service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      ),
      400,
      "Buyurtma holati noto'g'ri",
    );
  });

  it('returns error when order is already assigned to another courier', async () => {
    const { service } = setup({
      order: { courier_id: 'other-courier' },
    });

    await expectRpcStatus(
      service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      ),
      400,
      'Buyurtma allaqachon boshqa kuryerga biriktirilgan',
    );
  });

  // COURIER-SCAN: o'z ON_THE_ROAD buyurtmasini qayta skanlash endi QABUL
  // (WAITING) — `logistics-service.courier-scan-accepts.spec.ts`.

  // ===== 6qypMFeT — filial qabul qilgan WAITING buyurtma =====

  describe('6qypMFeT — WAITING (assign-to-courier bilan bir xil)', () => {
    const orderUpdates = (orderClient: { send: jest.Mock }) =>
      orderClient.send.mock.calls.filter(
        ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
      );

    it('filial pochtadan qabul qilgan, kuryersiz WAITING — biriktiriladi', async () => {
      const { service, orderClient } = setup({
        order: { status: Order_status.WAITING, post_id: 'p-branch' },
        openPost: {
          id: 'p-open',
          courier_id: 'c1',
          status: Post_status.SENT,
          order_quantity: 1,
          post_total_price: 1000,
        },
      });

      const result: any = await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );

      expect(result.statusCode).toBe(200);
      expect(result.data.idempotent).toBe(false);
      const updates = orderUpdates(orderClient);
      // RECEIVED oldi-qadami yo'q: bitta yozuv. COURIER-SCAN: WAITING qoladi
      // (kuryerda) — ON_THE_ROAD ga qaytmaydi.
      expect(updates).toHaveLength(1);
      expect(updates[0][1].dto).toEqual(
        expect.objectContaining({
          courier_id: 'c1',
          status: Order_status.WAITING,
          post_id: 'p-open',
        }),
      );
      expect(updates[0][1].requester).toEqual(
        expect.objectContaining({
          note: 'Order skan orqali courierga biriktirildi',
          courier_scan_guard: {
            status: Order_status.WAITING,
            post_id: 'p-branch',
            courier_id: null,
          },
        }),
      );
    });

    it('o‘z WAITING buyurtmasini qayta skan — idempotent, ON_THE_ROAD ga qaytmaydi', async () => {
      const { service, orderClient, postRepo } = setup({
        order: {
          status: Order_status.WAITING,
          courier_id: 'c1',
          post_id: 'p-open',
        },
        linkedPost: {
          id: 'p-open',
          courier_id: 'c1',
          status: Post_status.RECEIVED,
        },
      });

      const result: any = await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );

      expect(result.data).toEqual(
        expect.objectContaining({ idempotent: true, post_created: false }),
      );
      expect(orderUpdates(orderClient)).toHaveLength(0);
      expect(postRepo.save).not.toHaveBeenCalled();
    });

    it('boshqa kuryer qo‘lidagi WAITING (holder_courier_id) — 400, yozuv yo‘q', async () => {
      const { service, orderClient } = setup({
        order: { status: Order_status.WAITING, holder_courier_id: 'c2' },
      });

      await expectRpcStatus(
        service.scanAssignOrder(
          { id: 'c1', roles: ['courier'] },
          { qr_token: 'ORD-abc123' },
        ),
        400,
        'boshqa kuryerga biriktirilgan',
      );
      expect(orderUpdates(orderClient)).toHaveLength(0);
    });

    it('HQ kuryeri: HQ da turgan kuryersiz WAITING — biriktiriladi', async () => {
      const { service, orderClient } = setup({
        order: { status: Order_status.WAITING, branch_id: '1' },
        branchId: '1',
        branchType: 'HQ',
        hqBranchId: '1',
      });

      const result: any = await service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      );

      expect(result.data.idempotent).toBe(false);
      expect(orderUpdates(orderClient)).toHaveLength(1);
    });
  });

  // ===== P1b — skan bilan avtomatik filial qabuli =====

  const scanReceiveCalls = (orderClient: { send: jest.Mock }) =>
    orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) =>
        pattern.cmd === 'order.transfer_batch.receive_one_by_scan',
    );

  it('P1b: boshqa filialdagi buyurtma — paket kuryer filialiga atalgan bo‘lsa, skan qabul qiladi va biriktiradi', async () => {
    const { service, orderClient } = setup({
      // Buyurtma HQ'da (filial 99), kuryer esa filial 10'da. Paket 10'ga
      // jo'natilgan, shuning uchun status hamon ON_THE_ROAD.
      order: {
        branch_id: '99',
        status: Order_status.ON_THE_ROAD,
        courier_id: null,
      },
      branchId: '10',
      receiveByScan: { received: true },
      // Qabuldan keyingi haqiqiy holat: filial kuryerning filiali, status RECEIVED.
      orderAfterReceive: { branch_id: '10', status: Order_status.RECEIVED },
    });

    const result: any = await service.scanAssignOrder(
      { id: 'c1', roles: ['courier'] },
      { qr_token: 'ORD-abc123' },
    );

    // Filial qabuli chaqirildi — kuryer filiali bilan
    expect(scanReceiveCalls(orderClient)).toHaveLength(1);
    expect(scanReceiveCalls(orderClient)[0][1]).toEqual(
      expect.objectContaining({ order_id: '101', courier_branch_id: '10' }),
    );
    // Va shundan keyin kuryerga biriktirildi — ya'ni BITTA skan, ikki bo'g'in
    expect(result.data.order_id).toBe('101');
    const updateCalls = orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );
    expect(updateCalls.length).toBeGreaterThan(0);
    const assignCall = updateCalls[updateCalls.length - 1][1] as {
      dto: Record<string, unknown>;
    };
    expect(assignCall.dto).toEqual(
      expect.objectContaining({
        courier_id: 'c1',
        status: Order_status.WAITING,
      }),
    );
  });

  it('P1b: paket bu filialga atalmagan (received=false) -> 403, biriktirilmaydi', async () => {
    const { service, orderClient } = setup({
      order: { branch_id: '99', status: Order_status.ON_THE_ROAD },
      branchId: '10',
      receiveByScan: { received: false, reason: 'other_branch' },
    });

    await expectRpcStatus(
      service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      ),
      403,
      'Boshqa filial buyurtmasi — qabul qila olmaysiz',
    );

    const updateCalls = orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  // anKpzwxk (2a-band): tranzit posilka filialga qabul qilinadi (NEW), lekin
  // boshqa viloyat buyurtmasi kuryerga berilmaydi — viloyat qoidasi, 403
  // `district_not_served_by_branch` «Boshqa viloyat buyurtmasi».
  it('P1b: tranzit buyurtma (boshqa viloyat) -> 403 «Boshqa viloyat buyurtmasi», kuryerga biriktirilmaydi', async () => {
    const { service, orderClient } = setup({
      order: { branch_id: '99', status: Order_status.ON_THE_ROAD },
      branchId: '10',
      receiveByScan: { received: false, reason: 'transit' },
      orderAfterReceive: {
        branch_id: '10',
        status: Order_status.NEW,
        region_id: '2',
      },
    });

    await expectRpcStatus(
      service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      ),
      403,
      'Boshqa viloyat buyurtmasi — posilka filialingizga qabul qilindi',
    );

    const updateCalls = orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  it('P1b: guard xatosi (paket hali jo‘natilmagan) UMUMIY xabar bilan yashirilmaydi', async () => {
    const { service } = setup({
      order: { branch_id: '99', status: Order_status.ON_THE_ROAD },
      branchId: '10',
      receiveByScan: 'throw',
    });

    // Kuryer aynan SABABINI ko'rishi kerak — "boshqa filial buyurtmasi" chalg'ituvchi.
    await expectRpcStatus(
      service.scanAssignOrder(
        { id: 'c1', roles: ['courier'] },
        { qr_token: 'ORD-abc123' },
      ),
      400,
      "Paket hali jo'natilmagan",
    );
  });

  it('P1b: filial allaqachon mos — ortiqcha RPC chaqirilmaydi', async () => {
    const { service, orderClient } = setup({
      order: { branch_id: '10', status: Order_status.RECEIVED },
      branchId: '10',
    });

    await service.scanAssignOrder(
      { id: 'c1', roles: ['courier'] },
      { qr_token: 'ORD-abc123' },
    );

    expect(scanReceiveCalls(orderClient)).toHaveLength(0);
  });

  // ===== ITEM 5 — HQ kuryeri faqat HQ qabul qilgan buyurtmani oladi =====

  const updateCallsOf = (orderClient: { send: jest.Mock }) =>
    orderClient.send.mock.calls.filter(
      ([pattern]: [{ cmd: string }]) => pattern.cmd === 'order.update',
    );

  const hqSetup = (options: Parameters<typeof setup>[0] = {}) =>
    setup({ branchId: '1', branchType: 'HQ', hqBranchId: '1', ...options });

  const scanAsC1 = (service: LogisticsServiceService) =>
    service.scanAssignOrder(
      { id: 'c1', roles: ['courier'] },
      { qr_token: 'ORD-abc123' },
    );

  // Rad etilgan buyurtma butunlay tegilmay qolishi kerak.
  const expectUntouched = (ctx: ReturnType<typeof setup>) => {
    expect(updateCallsOf(ctx.orderClient)).toHaveLength(0);
    expect(scanReceiveCalls(ctx.orderClient)).toHaveLength(0);
    expect(ctx.postRepo.create).not.toHaveBeenCalled();
    expect(ctx.postRepo.save).not.toHaveBeenCalled();
    expect(ctx.postUpdateQb.execute).not.toHaveBeenCalled();
    expect(ctx.activityLog.log).not.toHaveBeenCalled();
  };

  const NOT_ACCEPTED_HQ =
    "Buyurtma hali bosh ofisda qabul qilinmagan (holati: yangi) — uni kuryerga berib bo'lmaydi. Avval bosh ofis registratori buyurtmani qabul qilishi kerak.";
  const IN_TRANSIT =
    "Buyurtma yo'lda — filiallar orasidagi pochta yoki paket ichida. U qabul qilinmaguncha bosh ofis kuryeri uni ololmaydi.";
  const IN_BATCH =
    "Buyurtma paketga joylangan — paket jo'natilib qabul qilinmaguncha bosh ofis kuryeri uni ololmaydi.";
  const NOT_AT_HQ =
    'Buyurtma bosh ofisda emas — boshqa filialda turibdi. Bosh ofis kuryeri faqat bosh ofisda turgan buyurtmani oladi.';

  describe('HQ kuryeri', () => {
    it('H1: HQ dagi NEW buyurtma — 400, buyurtma NEW bo‘lib qoladi (hech narsa yozilmaydi)', async () => {
      const ctx = hqSetup({
        order: { branch_id: '1', status: Order_status.NEW },
      });

      await expectRpcStatus(scanAsC1(ctx.service), 400, NOT_ACCEPTED_HQ);
      expectUntouched(ctx);
    });

    it('H2: HQ qabul qilgan (RECEIVED, holder HQ) buyurtma — biriktiriladi, RECEIVED oldi-qadami yo‘q', async () => {
      const ctx = hqSetup({
        order: {
          branch_id: '1',
          status: Order_status.RECEIVED,
          holder_type: 'HQ',
          holder_branch_id: null,
          post_id: 'p-region',
        },
        // Hudud NEW pochtasi (courier '0') — kuryerning pochtasi emas.
        linkedPost: {
          id: 'p-region',
          courier_id: '0',
          status: Post_status.NEW,
        },
      });

      const result: any = await scanAsC1(ctx.service);

      expect(result.data.idempotent).toBe(false);
      const updates = updateCallsOf(ctx.orderClient);
      expect(updates).toHaveLength(1);
      expect((updates[0][1] as { dto: Record<string, unknown> }).dto).toEqual(
        expect.objectContaining({
          courier_id: 'c1',
          status: Order_status.WAITING,
          post_id: 'p-open',
        }),
      );
      expect(scanReceiveCalls(ctx.orderClient)).toHaveLength(0);
    });

    it('H3: holder BRANCH, holder_branch_id = HQ — biriktiriladi', async () => {
      const ctx = hqSetup({
        order: {
          branch_id: '1',
          status: Order_status.RECEIVED,
          holder_type: 'BRANCH',
          holder_branch_id: '1',
        },
      });

      const result: any = await scanAsC1(ctx.service);

      expect(result.data.idempotent).toBe(false);
      expect(updateCallsOf(ctx.orderClient)).toHaveLength(1);
    });

    it('H4: filialga jo‘natilgan (dispatch) buyurtma — 400 yo‘lda, P1b chaqirilmaydi', async () => {
      const ctx = hqSetup({
        order: {
          branch_id: '20',
          holder_type: 'BRANCH',
          holder_branch_id: '20',
          status: Order_status.ON_THE_ROAD,
          courier_id: null,
          post_id: 'p-dispatch',
        },
        linkedPost: {
          id: 'p-dispatch',
          courier_id: '0',
          status: Post_status.SENT,
        },
      });

      await expectRpcStatus(scanAsC1(ctx.service), 400, IN_TRANSIT);
      expectUntouched(ctx);
    });

    it('H5: HQ ga kelayotgan paketdagi buyurtma — 400 yo‘lda, P1b HQ kuryeri uchun o‘chiq', async () => {
      const ctx = hqSetup({
        order: {
          branch_id: '30',
          status: Order_status.ON_THE_ROAD,
          current_batch_id: 'b1',
        },
        // P1b chaqirilganida qabul qilib yuborardi — chaqirilmasligi shart.
        receiveByScan: { received: true },
        orderAfterReceive: { branch_id: '1', status: Order_status.RECEIVED },
      });

      await expectRpcStatus(scanAsC1(ctx.service), 400, IN_TRANSIT);
      expectUntouched(ctx);
    });

    it('H5b: PENDING paketdagi (hali HQ da, RECEIVED) buyurtma — "paketga joylangan", "yo‘lda" emas', async () => {
      const ctx = hqSetup({
        order: {
          branch_id: '1',
          status: Order_status.RECEIVED,
          current_batch_id: 'b1',
        },
      });

      try {
        await scanAsC1(ctx.service);
        throw new Error('Expected RpcException');
      } catch (error) {
        expect(error).toBeInstanceOf(RpcException);
        const payload = (error as RpcException).getError() as {
          statusCode?: number;
          message?: string;
          data?: unknown;
        };
        // anKpzwxk (2b): HQ menejerining assign-to-courier yo'li bilan bir
        // xil — 409 `order_in_outgoing_batch`, `details.order_ids`.
        expect(payload).toEqual(
          expect.objectContaining({
            statusCode: 409,
            message: IN_BATCH,
            data: expect.objectContaining({
              reason: 'order_in_outgoing_batch',
              details: expect.objectContaining({
                order_ids: [expect.any(String)],
              }),
            }),
          }),
        );
        expect(payload.message).not.toContain("yo'lda");
      }
      expectUntouched(ctx);
    });

    it('H5c: HQ → filial PENDING partiyadagi NEW buyurtma — 409 order_in_outgoing_batch (400 «qabul qilinmagan» emas)', async () => {
      const ctx = hqSetup({
        order: {
          branch_id: '1',
          status: Order_status.NEW,
          current_batch_id: 'b1',
        },
      });

      try {
        await scanAsC1(ctx.service);
        throw new Error('Expected RpcException');
      } catch (error) {
        expect(error).toBeInstanceOf(RpcException);
        const payload = (error as RpcException).getError() as {
          statusCode?: number;
          message?: string;
          data?: unknown;
        };
        expect(payload).toEqual(
          expect.objectContaining({
            statusCode: 409,
            message: IN_BATCH,
            data: expect.objectContaining({
              reason: 'order_in_outgoing_batch',
              details: expect.objectContaining({
                order_ids: [expect.any(String)],
              }),
            }),
          }),
        );
      }
      expectUntouched(ctx);
    });

    it('H6: boshqa filialda turgan (RECEIVED) buyurtma — 403 HQ da emas', async () => {
      const ctx = hqSetup({
        order: { branch_id: '20', status: Order_status.RECEIVED },
      });

      await expectRpcStatus(scanAsC1(ctx.service), 403, NOT_AT_HQ);
      expectUntouched(ctx);
    });

    it('H7: boshqa kuryer qo‘lidagi buyurtma (holder_courier_id) — 400', async () => {
      const ctx = hqSetup({
        order: {
          branch_id: '1',
          status: Order_status.RECEIVED,
          holder_courier_id: 'other',
        },
      });

      await expectRpcStatus(scanAsC1(ctx.service), 400, 'boshqa kuryerga');
      expectUntouched(ctx);
    });

    it('H8: sotilgan buyurtma — 400 "Buyurtma sotilgan"', async () => {
      const ctx = hqSetup({
        order: { branch_id: '1', status: Order_status.SOLD },
      });

      await expectRpcStatus(
        scanAsC1(ctx.service),
        400,
        "Buyurtma sotilgan — uni kuryerga berib bo'lmaydi.",
      );
      expectUntouched(ctx);
    });

    // H9 (o'z ON_THE_ROAD buyurtmasini qayta skanlash) — COURIER-SCAN: endi
    // qabul (WAITING), `logistics-service.courier-scan-accepts.spec.ts`.

    it('H10: o‘z WAITING_CUSTOMER buyurtmasi — qayta skan = qabul (WAITING)', async () => {
      const ctx = hqSetup({
        order: {
          branch_id: '1',
          status: Order_status.WAITING_CUSTOMER,
          courier_id: 'c1',
          holder_courier_id: 'c1',
          holder_branch_id: '1',
        },
      });

      const result: any = await scanAsC1(ctx.service);

      expect(result.data.idempotent).toBe(false);
      const updates = updateCallsOf(ctx.orderClient);
      expect(updates).toHaveLength(1);
      expect((updates[0][1] as { dto: Record<string, unknown> }).dto).toEqual(
        expect.objectContaining({
          courier_id: 'c1',
          status: Order_status.WAITING,
        }),
      );
    });

    it('H11: javobda branch qatori yo‘q — HQ find_hq bilan aniqlanadi va NEW rad etiladi', async () => {
      const ctx = setup({
        branchId: '1',
        hqBranchId: '1',
        omitBranch: true,
        order: { branch_id: '1', status: Order_status.NEW },
      });

      await expectRpcStatus(scanAsC1(ctx.service), 400, NOT_ACCEPTED_HQ);
      expect(ctx.branchClient.send).toHaveBeenCalledWith(
        { cmd: 'branch.find_hq' },
        {},
      );
      expectUntouched(ctx);
    });

    it('H12: branch qatori yo‘q, filial HQ emas — odatdagi filial yo‘li bilan biriktiriladi', async () => {
      const ctx = setup({
        branchId: '10',
        hqBranchId: '1',
        omitBranch: true,
        order: { branch_id: '10', status: Order_status.RECEIVED },
      });

      const result: any = await scanAsC1(ctx.service);

      expect(result.data.idempotent).toBe(false);
      expect(updateCallsOf(ctx.orderClient)).toHaveLength(1);
    });

    it('H13: branch qatori yo‘q va find_hq yiqildi — fail closed, hech narsa yozilmaydi', async () => {
      const ctx = setup({
        branchId: '1',
        omitBranch: true,
        findHqError: true,
        order: { branch_id: '1', status: Order_status.NEW },
      });

      await expectRpcStatus(
        scanAsC1(ctx.service),
        503,
        "Bosh ofis ma'lumoti olinmadi — birozdan so'ng qayta urinib ko'ring",
      );
      expectUntouched(ctx);
    });
  });

  describe('filial kuryeri (D1 = YO‘Q — xatti-harakat o‘zgarmaydi)', () => {
    it('B1: o‘z filialidagi NEW buyurtma hamon avto-qabul qilinib biriktiriladi', async () => {
      const ctx = setup({
        branchId: '10',
        branchType: 'REGIONAL',
        order: { branch_id: '10', status: Order_status.NEW },
      });

      const result: any = await scanAsC1(ctx.service);

      expect(result.data.idempotent).toBe(false);
      const updates = updateCallsOf(ctx.orderClient);
      expect(updates).toHaveLength(2);
      expect((updates[0][1] as { dto: Record<string, unknown> }).dto).toEqual({
        status: Order_status.RECEIVED,
      });
      expect((updates[1][1] as { dto: Record<string, unknown> }).dto).toEqual(
        expect.objectContaining({
          courier_id: 'c1',
          status: Order_status.WAITING,
        }),
      );
      // Filial kuryeri uchun find_hq zaxirasi kerak emas (branch.type bor).
      expect(ctx.branchClient.send).not.toHaveBeenCalledWith(
        { cmd: 'branch.find_hq' },
        {},
      );
    });

    it('B2: HYBRID filial kuryeri uchun ham P1b ishlaydi', async () => {
      const ctx = setup({
        branchId: '10',
        branchType: 'HYBRID',
        order: {
          branch_id: '99',
          status: Order_status.ON_THE_ROAD,
          courier_id: null,
        },
        receiveByScan: { received: true },
        orderAfterReceive: { branch_id: '10', status: Order_status.RECEIVED },
      });

      const result: any = await scanAsC1(ctx.service);

      expect(scanReceiveCalls(ctx.orderClient)).toHaveLength(1);
      expect(result.data.order_id).toBe('101');
    });
  });
});
