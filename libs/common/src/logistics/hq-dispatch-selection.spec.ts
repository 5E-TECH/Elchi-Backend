import {
  buildPostDispatchAnnotation,
  hqDispatchSelectionOf,
  isSuperadminRequester,
  planHqDispatchSelection,
  POST_LEFT_BEHIND_REASON_LABELS,
  POST_LEFT_BEHIND_REASONS,
} from './hq-dispatch-selection';

/**
 * Trello ZQ5cb1KC (1-bosqich): Bosh ofis jo'natishida tanlov va qoldiq
 * qoidalari — filialga ham, HQ kuryeriga ham shu bitta funksiya.
 */
describe('planHqDispatchSelection', () => {
  const POST = ['101', '102', '103', '104', '105'];

  const plan = (
    selectedIds: string[],
    input: Record<string, unknown> | undefined,
    isSuperadmin = false,
  ) =>
    planHqDispatchSelection({
      selectedIds,
      postOrderIds: POST,
      input,
      isSuperadmin,
    });

  it('⭐ TC3: hammasi skanerlangan — qoldiq ham, sabab ham kerak emas', () => {
    const result = plan(POST, { scanned_order_ids: POST });
    expect(result).toEqual({
      ok: true,
      plan: {
        scannedIds: POST,
        manualIds: [],
        unscannedIds: [],
        unscannedReason: null,
        leftBehindIds: [],
        leftBehind: null,
      },
    });
  });

  it('⭐ TC4: registrator — bitta skansiz buyurtma ham 403 (id’lar bilan)', () => {
    const result = plan(['101', '102'], { scanned_order_ids: ['101'] });
    expect(result).toMatchObject({
      ok: false,
      rejection: {
        status: 403,
        reason: 'unscanned_selection_forbidden',
        details: { order_ids: ['102'] },
      },
    });
    if (!result.ok) {
      expect(result.rejection.message).toContain('№EL-100102');
      expect(result.rejection.message).toContain('Hech narsa jo');
    }
  });

  it('⭐ TC4: belgisiz so‘rov (eski sahifa / API) — hammasi skansiz hisoblanadi', () => {
    expect(plan(POST, {})).toMatchObject({
      ok: false,
      rejection: { status: 403, details: { order_ids: POST } },
    });
    expect(plan(POST, hqDispatchSelectionOf(undefined))).toMatchObject({
      ok: false,
      rejection: { status: 403 },
    });
  });

  it('⭐ TC4: qo‘lda kiritilgan EL raqami skan bilan teng; ikkalasida bo‘lsa — qo‘lda', () => {
    const result = plan(POST, {
      scanned_order_ids: ['101', '102', '103'],
      manual_order_ids: ['103', '104', '105'],
    });
    expect(result).toMatchObject({
      ok: true,
      plan: {
        scannedIds: ['101', '102'],
        manualIds: ['103', '104', '105'],
        unscannedIds: [],
      },
    });
  });

  it('pochtada yo‘q yoki tanlanmagan id belgisi hisobga olinmaydi, «064» = «64»', () => {
    const result = planHqDispatchSelection({
      selectedIds: ['64'],
      postOrderIds: ['64'],
      input: { scanned_order_ids: ['064', '999', 'abc', null, 0] },
      isSuperadmin: false,
    });
    expect(result).toMatchObject({
      ok: true,
      plan: { scannedIds: ['64'] },
    });
  });

  it('⭐ TC4: superadmin — skansiz tanlov sababsiz (yoki 3 belgidan qisqa) 400, sabab bilan o‘tadi', () => {
    expect(plan(POST, {}, true)).toMatchObject({
      ok: false,
      rejection: { status: 400, reason: 'unscanned_reason_required' },
    });
    expect(plan(POST, { unscanned_reason: '  ok ' }, true)).toMatchObject({
      ok: false,
      rejection: { status: 400, reason: 'unscanned_reason_required' },
    });
    const result = plan(
      POST,
      {
        scanned_order_ids: ['101'],
        unscanned_reason: '  Skaner   buzilgan\n',
      },
      true,
    );
    expect(result).toMatchObject({
      ok: true,
      plan: {
        unscannedIds: ['102', '103', '104', '105'],
        unscannedReason: 'Skaner buzilgan',
      },
    });
  });

  it('⭐ TC1/TC2: qoldiq bor, sabab yo‘q — 400 left_behind_reason_required, qoldiq id’lari bilan', () => {
    const result = plan(['101', '102', '103'], {
      scanned_order_ids: ['101', '102', '103'],
    });
    expect(result).toMatchObject({
      ok: false,
      rejection: {
        status: 400,
        reason: 'left_behind_reason_required',
        details: { order_ids: ['104', '105'] },
      },
    });
  });

  it.each([
    ['sabab noto‘g‘ri', { order_ids: ['104', '105'], reason: 'lost' }],
    ['id ro‘yxati bo‘sh', { order_ids: [], reason: 'not_found' }],
    ['«Boshqa» izohsiz', { order_ids: ['104', '105'], reason: 'other' }],
    [
      '«Boshqa» izohi juda qisqa',
      { order_ids: ['104', '105'], reason: 'other', note: ' x ' },
    ],
    ['obyekt emas', 'not_found'],
  ])('⭐ TC2: %s — 400', (_title, leftBehind) => {
    expect(
      plan(['101', '102', '103'], {
        scanned_order_ids: ['101', '102', '103'],
        left_behind: leftBehind,
      }),
    ).toMatchObject({
      ok: false,
      rejection: { status: 400, reason: 'left_behind_reason_required' },
    });
  });

  it('⭐ TC2: sabab bilan qoldiriladi; «Boshqa» izohi tozalanadi', () => {
    expect(
      plan(['101', '102', '103'], {
        scanned_order_ids: ['101', '102', '103'],
        left_behind: { order_ids: ['104', '105'], reason: 'next_bag' },
      }),
    ).toMatchObject({
      ok: true,
      plan: {
        leftBehindIds: ['104', '105'],
        leftBehind: {
          reason: 'next_bag',
          label: 'Keyingi qop bilan',
          note: null,
        },
      },
    });
    expect(
      plan(['101', '102', '103'], {
        scanned_order_ids: ['101', '102', '103'],
        left_behind: {
          order_ids: ['104', '105'],
          reason: 'other',
          note: '  Qop   ochilmagan ',
        },
      }),
    ).toMatchObject({
      ok: true,
      plan: {
        leftBehind: {
          reason: 'other',
          label: 'Boshqa',
          note: 'Qop ochilmagan',
        },
      },
    });
  });

  it('sahifa ochilgandan keyin tushgan buyurtma tan olinmagan — 409 post_orders_changed', () => {
    const result = plan(['101', '102', '103'], {
      scanned_order_ids: ['101', '102', '103'],
      left_behind: { order_ids: ['104'], reason: 'not_found' },
    });
    expect(result).toMatchObject({
      ok: false,
      rejection: {
        status: 409,
        reason: 'post_orders_changed',
        details: { order_ids: ['105'] },
      },
    });
  });

  it('tan olingan, lekin endi pochtada yo‘q id xato emas', () => {
    expect(
      plan(['101', '102', '103', '104'], {
        scanned_order_ids: ['101', '102', '103', '104'],
        left_behind: { order_ids: ['105', '777'], reason: 'damaged' },
      }),
    ).toMatchObject({ ok: true, plan: { leftBehindIds: ['105'] } });
  });

  it('skansiz tekshiruv qoldiqdan oldin: registrator qoldiq sababini bersa ham skansiz tanlov 403', () => {
    expect(
      plan(['101'], {
        left_behind: {
          order_ids: ['102', '103', '104', '105'],
          reason: 'not_found',
        },
      }),
    ).toMatchObject({ ok: false, rejection: { status: 403 } });
  });

  it('xabarda 10 tadan ortiq id qisqartiriladi', () => {
    const many = Array.from({ length: 14 }, (_, i) => String(200 + i));
    const result = planHqDispatchSelection({
      selectedIds: many,
      postOrderIds: many,
      input: {},
      isSuperadmin: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.rejection.message).toContain('(+4 ta)');
  });

  it('sabablar ro‘yxati bitta joyda va har biriga matn bor', () => {
    expect(POST_LEFT_BEHIND_REASONS).toEqual([
      'not_found',
      'damaged',
      'next_bag',
      'other',
    ]);
    for (const reason of POST_LEFT_BEHIND_REASONS) {
      expect(POST_LEFT_BEHIND_REASON_LABELS[reason]).toBeTruthy();
    }
  });
});

describe('buildPostDispatchAnnotation', () => {
  const basePlan = {
    scannedIds: ['101'],
    manualIds: ['102'],
    unscannedIds: ['103'],
    unscannedReason: 'Skaner buzilgan',
    leftBehindIds: ['104'],
    leftBehind: {
      reason: 'not_found' as const,
      label: 'Posilka topilmadi',
      note: null,
    },
  };

  it('faqat haqiqatda jo‘natilgan skansiz / qo‘lda buyurtmalar va qoldiq yoziladi', () => {
    expect(
      buildPostDispatchAnnotation({
        postId: '500',
        plan: basePlan,
        movedIds: ['101', '103'],
        destination: { kind: 'branch', id: '7' },
        requester: { id: '1', roles: ['superadmin'] },
      }),
    ).toEqual({
      post_id: '500',
      destination: { kind: 'branch', id: '7' },
      requester: { id: '1', roles: ['superadmin'] },
      unscanned: { order_ids: ['103'], reason: 'Skaner buzilgan' },
      left_behind: { order_ids: ['104'], reason: 'not_found', note: null },
    });
  });

  it('yozadigan narsa bo‘lmasa — null (hammasi skanerlangan, qoldiq yo‘q)', () => {
    expect(
      buildPostDispatchAnnotation({
        postId: '500',
        plan: {
          ...basePlan,
          manualIds: [],
          unscannedIds: [],
          leftBehindIds: [],
          leftBehind: null,
        },
        movedIds: ['101'],
        destination: { kind: 'courier', id: '93' },
        requester: undefined,
      }),
    ).toBeNull();
  });
});

describe('hqDispatchSelectionOf / isSuperadminRequester', () => {
  it('har doim obyekt qaytaradi — maydonlar bo‘lmasa ham', () => {
    expect(hqDispatchSelectionOf(null)).toEqual({
      scanned_order_ids: undefined,
      manual_order_ids: undefined,
      unscanned_reason: undefined,
      left_behind: undefined,
    });
    expect(
      hqDispatchSelectionOf({ scanned_order_ids: ['1'], extra: true }),
    ).toEqual({
      scanned_order_ids: ['1'],
      manual_order_ids: undefined,
      unscanned_reason: undefined,
      left_behind: undefined,
    });
  });

  it('superadmin roli katta-kichik harfdan qat’i nazar', () => {
    expect(isSuperadminRequester(['registrator', ' SuperAdmin '])).toBe(true);
    expect(isSuperadminRequester(['admin', 'manager'])).toBe(false);
    expect(isSuperadminRequester('superadmin')).toBe(false);
    expect(isSuperadminRequester(undefined)).toBe(false);
  });
});
