import { Order_status } from '../../enums';
import { PUBLIC_ERROR_CODES } from '../filters/public-error-fields';
import {
  CITY_ACTOR_ROLES,
  CITY_STATUSES,
  CITY_STATUS_ERROR_CODES,
  CITY_STATUS_ORDER_STATUSES,
  CITY_TERMINAL_STATUSES,
  CITY_TRANSITIONS,
  CITY_TRANSITIONS_BY_ID,
  CITY_TRANSITION_IDS,
  CityStatus,
  CityStatusTransitionError,
  assertCityTransition,
  canCityTransition,
  cityTransitionsFrom,
  findCityTransitions,
  isCityTerminalStatus,
  isOrderStatusConsistentWithCity,
  requiredCityTransitionInputs,
  type CityActorRole,
} from './city-status';
import {
  TEZKOR_CITY_ORDER_CMD,
  TEZKOR_CITY_ORDER_ERROR_CODES,
  hubDeliveryModeSql,
  isHubOrder,
} from './city-order.contract';

/**
 * Elchi Tezkor (BE-02 PR-A) — `city_status` mashinasi: jadvaldagi HAR
 * o'tish (har aktor bilan) o'tadi, jadvalda yo'qlari 409 bilan yiqiladi,
 * terminal statuslardan faqat T-26 chiqadi, T-27 `in_storage → replaced`.
 */
const S = CityStatus;

const expectNotAllowed = (
  from: CityStatus | null,
  to: CityStatus,
  actor: string,
  reason: 'transition' | 'actor',
) => {
  try {
    assertCityTransition(from, to, actor);
  } catch (error) {
    expect(error).toBeInstanceOf(CityStatusTransitionError);
    const typed = error as CityStatusTransitionError;
    expect(typed.code).toBe('CITY_STATUS_TRANSITION_NOT_ALLOWED');
    expect(typed.statusCode).toBe(409);
    expect(typed.reason).toBe(reason);
    expect(typed.toRpcError()).toEqual(
      expect.objectContaining({
        statusCode: 409,
        code: 'CITY_STATUS_TRANSITION_NOT_ALLOWED',
        from_status: from,
        to_status: to,
        data: null,
      }),
    );
    return;
  }
  throw new Error(`${from} → ${to} (${actor}) o'tmasligi kerak edi`);
};

describe('city_status — statuslar', () => {
  it('16 ta status, dizayn tartibida; replaced — 16-chi', () => {
    expect(CITY_STATUSES).toHaveLength(16);
    expect(new Set(CITY_STATUSES).size).toBe(16);
    expect(CITY_STATUSES).toEqual(Object.values(CityStatus));
    expect(CITY_STATUSES[15]).toBe('replaced');
  });

  it('terminal: delivered, returned, cancelled, lost, replaced', () => {
    expect([...CITY_TERMINAL_STATUSES].sort()).toEqual(
      ['cancelled', 'delivered', 'lost', 'replaced', 'returned'].sort(),
    );
    expect(isCityTerminalStatus(S.REPLACED)).toBe(true);
    expect(isCityTerminalStatus(S.IN_STORAGE)).toBe(false);
    expect(isCityTerminalStatus(S.FAILED)).toBe(false);
  });
});

describe('city_status — o‘tishlar jadvali', () => {
  it('T-01…T-27: 27 ta, id lar takrorlanmaydi, tartibda', () => {
    expect(CITY_TRANSITIONS.map((item) => item.id)).toEqual([
      ...CITY_TRANSITION_IDS,
    ]);
    expect(CITY_TRANSITION_IDS).toHaveLength(27);
    expect(Object.keys(CITY_TRANSITIONS_BY_ID)).toHaveLength(27);
  });

  it('har o‘tishda kamida bitta aktor, aktorlar ro‘yxatdan', () => {
    for (const item of CITY_TRANSITIONS) {
      expect(item.actors.length).toBeGreaterThan(0);
      for (const actor of item.actors) {
        expect(CITY_ACTOR_ROLES).toContain(actor);
      }
      // dispetcher qila oladigan hamma narsani katta dispetcher ham qiladi.
      if (item.actors.includes('dispatcher')) {
        expect(item.actors).toContain('senior_dispatcher');
      }
    }
  });

  it('har (from → to, aktor) kombinatsiyasi o‘tadi va shu o‘tishni qaytaradi', () => {
    let checked = 0;
    for (const item of CITY_TRANSITIONS) {
      for (const from of item.from) {
        for (const actor of item.actors) {
          const found = assertCityTransition(from, item.to, actor, item.id);
          expect(found).toBe(item);
          expect(canCityTransition(from, item.to, actor)).toBe(true);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(60);
  });

  it.each([
    ['T-01', null, S.CREATED, 'market'],
    ['T-02', S.CREATED, S.SEARCHING, 'system'],
    ['T-03', S.SEARCHING, S.ESCALATED, 'system'],
    ['T-04', S.ESCALATED, S.ASSIGNED, 'courier'],
    ['T-05', S.ASSIGNED, S.SEARCHING, 'dispatcher'],
    // BE-03 PR-C: J-02 (E-05) — tovar olinmagan buyurtma tizim tomonidan.
    ['T-05', S.ASSIGNED, S.SEARCHING, 'system'],
    ['T-06', S.ASSIGNED, S.AT_PICKUP, 'courier'],
    ['T-07', S.AT_PICKUP, S.SEARCHING, 'courier'],
    ['T-08', S.AT_PICKUP, S.PICKUP_FAILED, 'dispatcher'],
    ['T-09', S.PICKUP_FAILED, S.SEARCHING, 'market'],
    ['T-10', S.PICKUP_FAILED, S.CANCELLED, 'market'],
    ['T-11', S.AT_PICKUP, S.PICKED_UP, 'courier'],
    ['T-12', S.IN_STORAGE, S.PICKED_UP, 'branch_cashier'],
    ['T-13', S.PICKED_UP, S.PICKED_UP, 'dispatcher'],
    ['T-14', S.PICKED_UP, S.AT_DROPOFF, 'courier'],
    ['T-15', S.AT_DROPOFF, S.DELIVERED, 'courier'],
    ['T-16', S.PICKED_UP, S.FAILED, 'courier'],
    ['T-17', S.FAILED, S.RETURNING, 'system'],
    ['T-18', S.AT_DROPOFF, S.RETURNING, 'market'],
    ['T-19', S.RETURNING, S.RETURNED, 'courier'],
    ['T-20', S.FAILED, S.IN_STORAGE, 'branch_cashier'],
    ['T-21', S.RETURNING, S.IN_STORAGE, 'branch_cashier'],
    ['T-22', S.PICKED_UP, S.IN_STORAGE, 'senior_dispatcher'],
    ['T-23', S.IN_STORAGE, S.RETURNED, 'branch_cashier'],
    ['T-24', S.IN_STORAGE, S.LOST, 'system'],
    ['T-25', S.RETURNING, S.LOST, 'finance'],
    ['T-26', S.DELIVERED, S.AT_DROPOFF, 'finance'],
    ['T-27', S.IN_STORAGE, S.REPLACED, 'system'],
  ] as const)('%s: %s → %s (%s)', (id, from, to, actor) => {
    expect(assertCityTransition(from, to, actor).id).toBe(id);
  });

  it('in_storage → lost: tizim — T-24 (sukut), aniq id bilan T-25; dispetcher — T-25', () => {
    expect(findCityTransitions(S.IN_STORAGE, S.LOST).map((t) => t.id)).toEqual([
      'T-24',
      'T-25',
    ]);
    expect(assertCityTransition(S.IN_STORAGE, S.LOST, 'system').id).toBe(
      'T-24',
    );
    expect(
      assertCityTransition(S.IN_STORAGE, S.LOST, 'system', 'T-25').id,
    ).toBe('T-25');
    expect(assertCityTransition(S.IN_STORAGE, S.LOST, 'dispatcher').id).toBe(
      'T-25',
    );
    // T-24 ni dispetcher qila olmaydi.
    expect(canCityTransition(S.IN_STORAGE, S.LOST, 'dispatcher', 'T-24')).toBe(
      false,
    );
  });

  it('noto‘g‘ri transitionId — 409', () => {
    expect(() =>
      assertCityTransition(S.ASSIGNED, S.AT_PICKUP, 'courier', 'T-07'),
    ).toThrow(CityStatusTransitionError);
  });
});

describe('city_status — ruxsat etilmagan o‘tishlar', () => {
  it.each([
    [S.CREATED, S.PICKED_UP],
    [S.CREATED, S.DELIVERED],
    [S.SEARCHING, S.AT_PICKUP],
    [S.ASSIGNED, S.PICKED_UP],
    [S.AT_PICKUP, S.AT_DROPOFF],
    [S.PICKED_UP, S.DELIVERED],
    [S.PICKED_UP, S.CANCELLED],
    [S.AT_DROPOFF, S.CANCELLED],
    [S.FAILED, S.DELIVERED],
    [S.FAILED, S.RETURNED],
    [S.RETURNING, S.PICKED_UP],
    [S.IN_STORAGE, S.SEARCHING],
    [S.IN_STORAGE, S.IN_STORAGE],
    [S.ESCALATED, S.ESCALATED],
    [S.PICKUP_FAILED, S.ASSIGNED],
  ])('%s → %s — jadvalda yo‘q (409)', (from, to) => {
    for (const actor of CITY_ACTOR_ROLES) {
      expectNotAllowed(from, to, actor, 'transition');
    }
  });

  it('T-01 faqat yangi buyurtma: mavjud statusdan created ga qaytish yo‘q', () => {
    for (const from of CITY_STATUSES) {
      expectNotAllowed(from, S.CREATED, 'system', 'transition');
    }
  });

  it.each([
    [S.AT_PICKUP, S.PICKED_UP, 'dispatcher'], // T-11 — faqat kuryer
    [S.AT_PICKUP, S.PICKED_UP, 'market'],
    [S.AT_DROPOFF, S.DELIVERED, 'market'], // T-15
    [S.AT_DROPOFF, S.DELIVERED, 'finance'],
    [S.DELIVERED, S.AT_DROPOFF, 'dispatcher'], // T-26 — faqat moliya
    [S.DELIVERED, S.AT_DROPOFF, 'senior_dispatcher'],
    [S.SEARCHING, S.ESCALATED, 'dispatcher'], // T-03 — tizim
    [S.SEARCHING, S.CANCELLED, 'courier'], // T-10 — do'kon/dispetcher
    [S.PICKUP_FAILED, S.SEARCHING, 'dispatcher'], // T-09 — do'kon
    [S.FAILED, S.IN_STORAGE, 'courier'], // T-20 — kassir qabul qiladi
    [S.IN_STORAGE, S.REPLACED, 'dispatcher'], // T-27 — tizim
    [S.IN_STORAGE, S.REPLACED, 'branch_cashier'],
    [null, S.CREATED, 'courier'], // T-01
    [S.FAILED, S.RETURNING, 'courier'], // T-17 — tizim
  ] as const)('%s → %s: «%s» uchun emas (409, actor)', (from, to, actor) => {
    expectNotAllowed(from, to, actor, 'actor');
  });

  it('noma’lum rol (superadmin, admin) — hech bir o‘tishni bajarmaydi', () => {
    for (const item of CITY_TRANSITIONS) {
      for (const from of item.from) {
        expect(canCityTransition(from, item.to, 'superadmin')).toBe(false);
        expect(canCityTransition(from, item.to, 'admin')).toBe(false);
      }
    }
  });
});

describe('city_status — terminal statuslar', () => {
  it('terminal statuslardan chiqish yo‘q, faqat T-26 delivered → at_dropoff', () => {
    for (const status of CITY_TERMINAL_STATUSES) {
      const exits = cityTransitionsFrom(status);
      if (status === S.DELIVERED) {
        expect(exits.map((t) => [t.id, t.to])).toEqual([
          ['T-26', S.AT_DROPOFF],
        ]);
      } else {
        expect(exits).toEqual([]);
      }
      for (const to of CITY_STATUSES) {
        if (status === S.DELIVERED && to === S.AT_DROPOFF) continue;
        for (const actor of CITY_ACTOR_ROLES) {
          expect(canCityTransition(status, to, actor)).toBe(false);
        }
      }
    }
  });

  it('T-27: faqat in_storage → replaced; replaced ga boshqa yo‘l yo‘q', () => {
    const into = CITY_TRANSITIONS.filter((t) => t.to === S.REPLACED);
    expect(into.map((t) => [t.id, t.from])).toEqual([['T-27', [S.IN_STORAGE]]]);
    expect(CITY_TRANSITIONS_BY_ID['T-27'].orderStatusGuard).toEqual([
      Order_status.CANCELLED,
    ]);
    expect(CITY_TRANSITIONS_BY_ID['T-27'].orderStatusEffect).toBeNull();
  });

  it('har terminal bo‘lmagan statusdan kamida bitta chiqish bor (tiqilib qolmaydi)', () => {
    for (const status of CITY_STATUSES) {
      if (isCityTerminalStatus(status)) continue;
      expect(cityTransitionsFrom(status).length).toBeGreaterThan(0);
    }
  });

  it('har statusga kamida bitta yo‘l bor (created dan erishiladi)', () => {
    const reached = new Set<CityStatus>([S.CREATED]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const item of CITY_TRANSITIONS) {
        if (
          item.from.some((from) => from !== null && reached.has(from)) &&
          !reached.has(item.to)
        ) {
          reached.add(item.to);
          grew = true;
        }
      }
    }
    expect([...reached].sort()).toEqual([...CITY_STATUSES].sort());
  });
});

describe('city_status — kirishlar va orders.status', () => {
  it('reason — har aktorga, gps — faqat kuryerga majburiy', () => {
    const t16 = CITY_TRANSITIONS_BY_ID['T-16'];
    expect(requiredCityTransitionInputs(t16, 'courier')).toEqual([
      'reason',
      'gps',
    ]);
    expect(requiredCityTransitionInputs(t16, 'dispatcher')).toEqual(['reason']);
    expect(
      requiredCityTransitionInputs(
        CITY_TRANSITIONS_BY_ID['T-06'],
        'dispatcher',
      ),
    ).toEqual([]);
    expect(
      requiredCityTransitionInputs(CITY_TRANSITIONS_BY_ID['T-26'], 'finance'),
    ).toEqual(['reason']);
    for (const id of [
      'T-05',
      'T-08',
      'T-10',
      'T-16',
      'T-25',
      'T-26',
    ] as const) {
      expect(CITY_TRANSITIONS_BY_ID[id].requires).toContain('reason');
    }
  });

  it('pul nuqtalari: olish, topshirish, yetkazilmadi, qaytarish, tuzatish', () => {
    const effects = Object.fromEntries(
      CITY_TRANSITIONS.filter((t) => t.orderStatusEffect !== null).map((t) => [
        t.id,
        t.orderStatusEffect,
      ]),
    );
    expect(effects).toEqual({
      'T-10': 'cancel_pre_delivery',
      'T-11': 'city_pickup',
      'T-15': 'sell',
      'T-16': 'cancel',
      'T-18': 'cancel',
      'T-19': 'mark_returned_to_market',
      'T-23': 'mark_returned_to_market',
      'T-26': 'rollback_waiting',
    });
  });

  it('har status uchun orders.status xaritasi bor; lost — cheklanmagan', () => {
    expect(Object.keys(CITY_STATUS_ORDER_STATUSES).sort()).toEqual(
      [...CITY_STATUSES].sort(),
    );
    for (const status of [
      S.CREATED,
      S.SEARCHING,
      S.ESCALATED,
      S.ASSIGNED,
      S.AT_PICKUP,
      S.PICKUP_FAILED,
    ]) {
      expect(CITY_STATUS_ORDER_STATUSES[status]).toEqual([Order_status.NEW]);
    }
    expect(isOrderStatusConsistentWithCity(S.DELIVERED, 'sold')).toBe(true);
    expect(isOrderStatusConsistentWithCity(S.DELIVERED, 'paid')).toBe(true);
    expect(isOrderStatusConsistentWithCity(S.DELIVERED, 'partly_paid')).toBe(
      false,
    );
    expect(
      isOrderStatusConsistentWithCity(S.RETURNED, 'returned_to_market'),
    ).toBe(true);
    expect(isOrderStatusConsistentWithCity(S.REPLACED, 'cancelled')).toBe(true);
    expect(isOrderStatusConsistentWithCity(S.LOST, 'waiting')).toBe(true);
    expect(isOrderStatusConsistentWithCity(S.SEARCHING, 'received')).toBe(
      false,
    );
  });

  it('o‘tish effekti va maqsad status xaritasi bir-biriga zid emas', () => {
    const effectResult: Record<string, Order_status[]> = {
      city_pickup: [Order_status.WAITING],
      sell: [Order_status.SOLD, Order_status.PAID],
      cancel: [Order_status.CANCELLED],
      cancel_pre_delivery: [Order_status.CANCELLED],
      mark_returned_to_market: [Order_status.RETURNED_TO_MARKET],
      rollback_waiting: [Order_status.WAITING],
    };
    for (const item of CITY_TRANSITIONS) {
      if (!item.orderStatusEffect) continue;
      const allowed = CITY_STATUS_ORDER_STATUSES[item.to];
      for (const result of effectResult[item.orderStatusEffect]) {
        expect(allowed === null || allowed.includes(result)).toBe(true);
      }
    }
  });
});

describe('city order kontrakti', () => {
  it('xato kodlari ommaviy ro‘yxatda (gateway javobiga chiqadi)', () => {
    expect(
      PUBLIC_ERROR_CODES[CITY_STATUS_ERROR_CODES.TRANSITION_NOT_ALLOWED],
    ).toEqual(['from_status', 'to_status']);
    expect(
      PUBLIC_ERROR_CODES[TEZKOR_CITY_ORDER_ERROR_CODES.VERSION_CONFLICT],
    ).toEqual(['current_version', 'city_status']);
    expect(PUBLIC_ERROR_CODES[TEZKOR_CITY_ORDER_ERROR_CODES.NOT_FOUND]).toEqual(
      [],
    );
    expect(
      PUBLIC_ERROR_CODES[TEZKOR_CITY_ORDER_ERROR_CODES.INPUT_REQUIRED],
    ).toEqual(['field']);
  });

  it('RMQ nomlari `order.city.*` uslubida va takrorlanmaydi', () => {
    const names = Object.values(TEZKOR_CITY_ORDER_CMD);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^order\.city\.[a-z_]+$/);
  });

  it('hub filtri: SQL sharti va yuklangan obyekt', () => {
    expect(hubDeliveryModeSql('o')).toBe("o.delivery_mode = 'hub'");
    expect(isHubOrder({ delivery_mode: 'hub' })).toBe(true);
    expect(isHubOrder({})).toBe(true);
    expect(isHubOrder({ delivery_mode: 'city' })).toBe(false);
  });

  it('aktor rollari Roles qiymatlari bilan bir xil satr (system dan tashqari)', () => {
    const roles: CityActorRole[] = [...CITY_ACTOR_ROLES];
    expect(roles).toEqual(
      expect.arrayContaining([
        'market',
        'courier',
        'dispatcher',
        'senior_dispatcher',
        'finance',
        'branch_cashier',
        'system',
      ]),
    );
  });
});
