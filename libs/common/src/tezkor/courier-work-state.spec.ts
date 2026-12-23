import {
  COURIER_COD_BLOCK_REASONS,
  COURIER_WORK_EVENTS,
  COURIER_WORK_STATES,
  addCourierCodBlockReason,
  canCourierWorkTransition,
  courierCodAllowed,
  courierWorkEventsFrom,
  effectiveCourierCodBlockReasons,
  isCourierCodBlockReason,
  isCourierWorkState,
  nextCourierWorkState,
  normalizeCourierCodBlockReasons,
  removeCourierCodBlockReason,
  type CourierWorkEvent,
  type CourierWorkState,
} from './courier-work-state';

/**
 * Elchi Tezkor (BE-03 PR-A) — kuryer ish holati mashinasi va COD bloki.
 */
describe('courier work state — o‘tishlar', () => {
  const ok = (
    from: CourierWorkState,
    event: CourierWorkEvent,
    activeOrders = 0,
  ) => {
    const result = nextCourierWorkState(from, event, { activeOrders });
    expect(result.ok).toBe(true);
    return result.ok ? result.to : null;
  };

  it('⭐ asosiy yo‘l: offline → online ⇄ on_order → break → online → offline', () => {
    expect(ok('offline', 'shift_start')).toBe('online');
    expect(ok('online', 'order_assigned', 1)).toBe('on_order');
    expect(ok('on_order', 'order_assigned', 2)).toBe('on_order');
    expect(ok('on_order', 'orders_cleared')).toBe('online');
    expect(ok('online', 'break_start')).toBe('break');
    expect(ok('break', 'break_end')).toBe('online');
    expect(ok('online', 'shift_end')).toBe('offline');
  });

  it('tanaffusdan qaytish — faol buyurtma bo‘lsa on_order', () => {
    expect(ok('on_order', 'break_start', 1)).toBe('break');
    expect(ok('break', 'break_end', 1)).toBe('on_order');
    expect(ok('break', 'break_end', 0)).toBe('online');
  });

  it('⭐ smenani yopish: on_order yoki faol buyurtma — ACTIVE_ORDERS_EXIST', () => {
    expect(nextCourierWorkState('on_order', 'shift_end')).toMatchObject({
      ok: false,
      code: 'ACTIVE_ORDERS_EXIST',
      active_orders: 1,
    });
    expect(
      nextCourierWorkState('online', 'shift_end', { activeOrders: 2 }),
    ).toMatchObject({
      ok: false,
      code: 'ACTIVE_ORDERS_EXIST',
      active_orders: 2,
    });
    expect(
      nextCourierWorkState('break', 'shift_end', { activeOrders: 1 }),
    ).toMatchObject({ ok: false, code: 'ACTIVE_ORDERS_EXIST' });
    expect(ok('break', 'shift_end')).toBe('offline');
  });

  it('⭐ ruxsat etilmagan o‘tishlar — TRANSITION_NOT_ALLOWED (from_state, event)', () => {
    const cases: Array<[CourierWorkState, CourierWorkEvent]> = [
      ['offline', 'shift_end'],
      ['offline', 'break_start'],
      ['online', 'shift_start'],
      ['break', 'break_start'],
      ['online', 'break_end'],
      ['blocked', 'shift_start'],
      ['emergency', 'shift_end'],
      ['offline', 'sos_opened'],
      ['offline', 'unblock'],
      ['on_order', 'gps_lost'],
    ];
    for (const [from, event] of cases) {
      expect(nextCourierWorkState(from, event)).toEqual({
        ok: false,
        code: 'COURIER_WORK_STATE_TRANSITION_NOT_ALLOWED',
        from,
        event,
      });
      expect(canCourierWorkTransition(from, event)).toBe(false);
    }
  });

  it('SOS, blok, GPS yo‘qolishi', () => {
    expect(ok('on_order', 'sos_opened')).toBe('emergency');
    expect(ok('emergency', 'sos_closed', 1)).toBe('on_order');
    expect(ok('emergency', 'sos_closed')).toBe('online');
    for (const from of COURIER_WORK_STATES) {
      expect(ok(from, 'block')).toBe('blocked');
    }
    expect(ok('blocked', 'unblock')).toBe('offline');
    expect(ok('online', 'gps_lost')).toBe('offline');
    expect(
      nextCourierWorkState('online', 'gps_lost', { activeOrders: 1 }),
    ).toMatchObject({ ok: false, code: 'ACTIVE_ORDERS_EXIST' });
  });

  it('har holatdan chiqish hodisalari (ilova tugmalari)', () => {
    expect(courierWorkEventsFrom('offline')).toEqual(['shift_start', 'block']);
    expect(courierWorkEventsFrom('break')).toEqual(
      expect.arrayContaining(['break_end', 'shift_end', 'sos_opened', 'block']),
    );
    for (const state of COURIER_WORK_STATES) {
      for (const event of courierWorkEventsFrom(state)) {
        expect(COURIER_WORK_EVENTS).toContain(event);
      }
    }
  });

  it('turlar', () => {
    expect(isCourierWorkState('online')).toBe(true);
    expect(isCourierWorkState('busy')).toBe(false);
    expect(isCourierWorkState(null)).toBe(false);
  });
});

describe('COD bloki sabablari', () => {
  it('⭐ normalizatsiya: noma’lum tashlanadi, takrorsiz, kanonik tartib', () => {
    expect(
      normalizeCourierCodBlockReasons([
        'overdue_debt',
        'x',
        'cash_not_handed',
        'overdue_debt',
        7,
      ]),
    ).toEqual(['cash_not_handed', 'overdue_debt']);
    expect(normalizeCourierCodBlockReasons(null)).toEqual([]);
    expect(isCourierCodBlockReason('deposit_deficit')).toBe(true);
    expect(isCourierCodBlockReason('Deposit_deficit')).toBe(false);
  });

  it('qo‘shish / olib tashlash; bo‘sh = COD ruxsat', () => {
    const one = addCourierCodBlockReason([], 'open_discrepancy');
    expect(one).toEqual(['open_discrepancy']);
    expect(courierCodAllowed(one)).toBe(false);
    expect(addCourierCodBlockReason(one, 'open_discrepancy')).toEqual(one);
    expect(removeCourierCodBlockReason(one, 'open_discrepancy')).toEqual([]);
    expect(courierCodAllowed([])).toBe(true);
    expect(COURIER_COD_BLOCK_REASONS).toHaveLength(6);
  });

  it('shtat kuryeri — javobgarlik shartnomasi yo‘q → no_liability_contract', () => {
    expect(
      effectiveCourierCodBlockReasons({
        stored: [],
        employmentType: 'staff',
        staffLiabilityContract: false,
      }),
    ).toEqual(['no_liability_contract']);
    expect(
      effectiveCourierCodBlockReasons({
        stored: ['overdue_debt'],
        employmentType: 'staff',
        staffLiabilityContract: true,
      }),
    ).toEqual(['overdue_debt']);
    expect(
      effectiveCourierCodBlockReasons({
        stored: [],
        employmentType: 'self_employed',
      }),
    ).toEqual([]);
  });
});
