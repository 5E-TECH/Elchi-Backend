import {
  DISPATCH_CANDIDATE_REJECT_REASONS,
  DISPATCH_MANUAL_SOFT_REASONS,
  TEZKOR_DISPATCH_OFFER_ERROR_CODES as CODES,
  buildDispatchEarningSnapshot,
  classifyManualAssign,
  dispatchEscalateAt,
  dispatchJobFromSnapshot,
  dispatchOfferWindowOpen,
  dispatchRouteDistanceM,
  dispatchScore,
  evaluateDispatchCandidate,
  isCompleteDispatchSnapshot,
  planDispatchRadius,
  rankDispatchCandidates,
  straightLineEtaSeconds,
  type DispatchCandidateInput,
  type DispatchCandidateRejectReason,
} from './dispatch-offer.contract';
import {
  DISPATCH_SETTINGS_DEFAULTS,
  parseDispatchSettings,
} from './dispatch.contract';
import type { CityDispatchSnapshot } from './city-order.contract';

// 2026-12-23 12:00 Toshkent (07:00Z) — ish vaqti ichida.
const NOW = new Date('2026-12-23T07:00:00Z');
const PICKUP = { lat: 41.3, lng: 69.25 };

const base = (): DispatchCandidateInput => ({
  now: NOW,
  job: {
    service_level: 'standard',
    size_class: 'S',
    pickup_lat: PICKUP.lat,
    pickup_lng: PICKUP.lng,
    dropoff_lat: 41.31,
    dropoff_lng: 69.26,
    distance_m: 2_000,
    cod_amount: 0,
    max_cash_exposure: 100_000,
    requires_thermo: false,
    excluded_courier_ids: [],
  },
  state: {
    courier_id: '7',
    work_state: 'online',
    shift_id: '11',
    // ~1,1 km shimolda
    lat: 41.31,
    lng: 69.25,
    last_seen_at: new Date(NOW.getTime() - 10_000),
    device_id: 'dev-1',
    cash_on_hand: 0,
    cod_block_reasons: [],
    active_city_orders: 0,
    active_hub_orders: 0,
    has_returning: false,
    pending_offer_id: null,
  },
  profile: {
    exists: true,
    user_active: true,
    employment_type: 'self_employed',
    transport: 'bike',
    cash_limit: 500_000,
    home_branch_id: '1',
    thermo_bag_approved: false,
    sanitary_valid_until: null,
    staff_liability_contract: false,
    application_status: 'approved',
    status: 'active',
    blocked_until: null,
    approved_device_id: 'dev-1',
  },
  radiusM: 3_000,
  settings: DISPATCH_SETTINGS_DEFAULTS,
  pilotHqOnly: true,
  hqBranchId: '1',
  offerWindowOpen: true,
});

type Patch = (input: DispatchCandidateInput) => void;
const reasonsOf = (patch: Patch): DispatchCandidateRejectReason[] => {
  const input = base();
  patch(input);
  return evaluateDispatchCandidate(input).reasons;
};

describe('1-qadam filtri (evaluateDispatchCandidate)', () => {
  it('hamma shart bajarilgan — mos, masofa hisoblanadi', () => {
    const result = evaluateDispatchCandidate(base());
    expect(result).toMatchObject({ eligible: true, reasons: [] });
    expect(result.pickup_distance_m).toBeGreaterThan(1_000);
    expect(result.pickup_distance_m).toBeLessThan(1_200);
  });

  const table: Array<[string, Patch, DispatchCandidateRejectReason]> = [
    // (1) smena / holat / signal / qurilma
    [
      'offline',
      (i) => {
        i.state.work_state = 'offline';
        i.state.shift_id = null;
      },
      'not_on_shift',
    ],
    [
      'tanaffusda',
      (i) => {
        i.state.work_state = 'break';
      },
      'not_available',
    ],
    [
      'favqulodda',
      (i) => {
        i.state.work_state = 'emergency';
      },
      'not_available',
    ],
    [
      'bloklangan',
      (i) => {
        i.state.work_state = 'blocked';
      },
      'not_available',
    ],
    [
      'signal 61 s eski',
      (i) => {
        i.state.last_seen_at = new Date(NOW.getTime() - 61_000);
      },
      'gps_stale',
    ],
    [
      'koordinata yo‘q',
      (i) => {
        i.state.lat = null;
        i.state.lng = null;
      },
      'gps_stale',
    ],
    [
      'qurilma boshqa',
      (i) => {
        i.state.device_id = 'dev-2';
      },
      'device_not_approved',
    ],
    [
      'tasdiqlangan qurilma yo‘q',
      (i) => {
        i.profile!.approved_device_id = null;
      },
      'device_not_approved',
    ],
    // profil
    [
      'ariza tasdiqlanmagan',
      (i) => {
        i.profile!.application_status = 'submitted';
      },
      'profile_not_approved',
    ],
    [
      'akkaunt faol emas',
      (i) => {
        i.profile!.user_active = false;
      },
      'profile_not_approved',
    ],
    [
      'profil bloklangan',
      (i) => {
        i.profile!.blocked_until = '2026-12-24T00:00:00Z';
      },
      'profile_not_approved',
    ],
    [
      'profil yo‘q (identity javob bermadi)',
      (i) => {
        i.profile = null;
      },
      'profile_not_approved',
    ],
    [
      'pilot: HQ emas',
      (i) => {
        i.profile!.home_branch_id = '2';
      },
      'pilot_hq_only',
    ],
    // (2) transport ↔ o'lcham
    [
      'velosiped + L',
      (i) => {
        i.job.size_class = 'L';
      },
      'transport_size',
    ],
    [
      'piyoda + M',
      (i) => {
        i.profile!.transport = 'foot';
        i.job.size_class = 'M';
      },
      'transport_size',
    ],
    [
      'piyoda + 4 km yo‘l',
      (i) => {
        i.profile!.transport = 'foot';
        i.job.distance_m = 4_000;
      },
      'foot_too_far',
    ],
    [
      'transport yo‘q',
      (i) => {
        i.profile!.transport = null;
      },
      'transport_size',
    ],
    // (3) issiqlik sumkasi + sanitariya
    [
      'oziq-ovqat, sumka yo‘q',
      (i) => {
        i.job.requires_thermo = true;
      },
      'thermo_required',
    ],
    [
      'oziq-ovqat, sanitariya muddati o‘tgan',
      (i) => {
        i.job.requires_thermo = true;
        i.profile!.thermo_bag_approved = true;
        i.profile!.sanitary_valid_until = '2026-12-22';
      },
      'thermo_required',
    ],
    // (4) COD bloki
    [
      'naqd buyurtma, qarz bloki',
      (i) => {
        i.job.cod_amount = 50_000;
        i.state.cod_block_reasons = ['overdue_debt'];
      },
      'cod_blocked',
    ],
    [
      'naqd buyurtma, depozit kamomadi (ega qarori)',
      (i) => {
        i.job.cod_amount = 50_000;
        i.state.cod_block_reasons = ['deposit_deficit'];
      },
      'cod_blocked',
    ],
    [
      'naqd buyurtma, shtat shartnomasiz',
      (i) => {
        i.job.cod_amount = 50_000;
        i.profile!.employment_type = 'staff';
        i.profile!.staff_liability_contract = false;
      },
      'cod_blocked',
    ],
    // (5) naqd limiti
    [
      'qo‘ldagi naqd + xavf > limit',
      (i) => {
        i.state.cash_on_hand = 450_000;
      },
      'cash_limit',
    ],
    // (6)/(7) faol buyurtmalar
    [
      'faol Tezkor buyurtma (MVP 1)',
      (i) => {
        i.state.work_state = 'on_order';
        i.state.active_city_orders = 1;
      },
      'busy',
    ],
    [
      'hub buyurtma',
      (i) => {
        i.state.active_hub_orders = 1;
      },
      'busy',
    ],
    [
      'qaytarayotgan kuryer',
      (i) => {
        i.state.has_returning = true;
      },
      'busy',
    ],
    [
      'tezkor buyurtma, kuryerda buyurtma bor',
      (i) => {
        i.settings = {
          ...DISPATCH_SETTINGS_DEFAULTS,
          max_active_city_orders: 2,
        };
        i.job.service_level = 'express';
        i.state.active_city_orders = 1;
      },
      'express_busy',
    ],
    // (8) taklif
    [
      'boshqa ochiq taklif',
      (i) => {
        i.state.pending_offer_id = '99';
      },
      'pending_offer',
    ],
    [
      'shu ishda oldin (T-05 / rad)',
      (i) => {
        i.job.excluded_courier_ids = ['7'];
      },
      'excluded',
    ],
    // (9) radius
    [
      'radiusdan tashqarida',
      (i) => {
        i.radiusM = 1_000;
      },
      'outside_radius',
    ],
    // (10) ish kuni oxiri
    [
      '21:00 dan keyin',
      (i) => {
        i.offerWindowOpen = false;
      },
      'after_cutoff',
    ],
  ];

  it.each(table)('%s → %s', (_name, patch, reason) => {
    const reasons = reasonsOf(patch);
    expect(reasons).toContain(reason);
  });

  it('har sabab jadvalda kamida bir marta tekshirilgan', () => {
    const covered = new Set(table.map(([, , reason]) => reason));
    for (const reason of DISPATCH_CANDIDATE_REJECT_REASONS) {
      expect(covered.has(reason)).toBe(true);
    }
  });

  it('naqdsiz buyurtmada COD bloki to‘siq emas; pilot o‘chiq — HQ shart emas', () => {
    expect(
      reasonsOf((i) => {
        i.state.cod_block_reasons = ['overdue_debt'];
      }),
    ).toEqual([]);
    expect(
      reasonsOf((i) => {
        i.pilotHqOnly = false;
        i.profile!.home_branch_id = '2';
      }),
    ).toEqual([]);
  });

  it('mock_suspected — sabab EMAS (ega qarori 2026-12-22)', () => {
    const input = base();
    (input.state as unknown as Record<string, unknown>).mock_suspected = true;
    expect(evaluateDispatchCandidate(input).eligible).toBe(true);
  });

  it('oziq-ovqat: sumka + amaldagi sanitariya — mos; shtat + shartnoma — COD mumkin', () => {
    expect(
      reasonsOf((i) => {
        i.job.requires_thermo = true;
        i.profile!.thermo_bag_approved = true;
        i.profile!.sanitary_valid_until = '2026-12-23';
      }),
    ).toEqual([]);
    expect(
      reasonsOf((i) => {
        i.job.cod_amount = 50_000;
        i.profile!.employment_type = 'staff';
        i.profile!.staff_liability_contract = true;
      }),
    ).toEqual([]);
  });

  it('mashina L ni oladi; on_order kuryer chegara 2 bo‘lsa — standart mumkin', () => {
    expect(
      reasonsOf((i) => {
        i.profile!.transport = 'car';
        i.job.size_class = 'L';
      }),
    ).toEqual([]);
    expect(
      reasonsOf((i) => {
        i.settings = {
          ...DISPATCH_SETTINGS_DEFAULTS,
          max_active_city_orders: 2,
        };
        i.state.work_state = 'on_order';
        i.state.active_city_orders = 1;
      }),
    ).toEqual([]);
  });
});

describe('qo‘lda biriktirish (classifyManualAssign)', () => {
  const evaluation = (patch: Patch) => {
    const input = base();
    patch(input);
    return evaluateDispatchCandidate(input);
  };
  const decide = (
    patch: Patch,
    role = 'dispatcher',
    overrideReason: string | null = null,
    cashOnHand = 0,
  ) =>
    classifyManualAssign({
      evaluation: evaluation(patch),
      role,
      overrideReason,
      cashOnHand,
      maxCashExposure: 100_000,
      cashLimit: 500_000,
      maxOverridePct: 20,
    });

  it('yumshoq shartlar (radius, eski GPS, oldin rad, ish kuni oxiri) chetlab o‘tiladi', () => {
    const decision = decide((i) => {
      i.radiusM = 500;
      i.state.last_seen_at = new Date(NOW.getTime() - 600_000);
      i.job.excluded_courier_ids = ['7'];
      i.offerWindowOpen = false;
    });
    expect(decision).toEqual({
      ok: true,
      cash_override: false,
      overridden: ['gps_stale', 'excluded', 'outside_radius', 'after_cutoff'],
    });
    expect(DISPATCH_MANUAL_SOFT_REASONS).toHaveLength(4);
  });

  it('COD bloki — hech kim chetlab o‘tmaydi (admin ham)', () => {
    const decision = decide(
      (i) => {
        i.job.cod_amount = 1;
        i.state.cod_block_reasons = ['cash_not_handed'];
      },
      'superadmin',
      'sabab bor',
    );
    expect(decision).toMatchObject({
      ok: false,
      statusCode: 409,
      code: CODES.COD_BLOCKED,
    });
  });

  it('transport mos emas — 409 TRANSPORT_SIZE_MISMATCH', () => {
    expect(
      decide((i) => {
        i.job.size_class = 'L';
      }),
    ).toMatchObject({
      ok: false,
      statusCode: 409,
      code: CODES.TRANSPORT_SIZE_MISMATCH,
    });
  });

  it('qattiq shartlar (smena, band, profil) — 409 COURIER_NOT_ELIGIBLE (faqat qattiqlari)', () => {
    expect(
      decide((i) => {
        i.state.work_state = 'break';
        i.radiusM = 500;
      }),
    ).toEqual({
      ok: false,
      statusCode: 409,
      code: CODES.COURIER_NOT_ELIGIBLE,
      reasons: ['not_available'],
    });
  });

  it('naqd limiti: sababsiz 409; dispetcher — 403; katta dispetcher ≤ 20% — ok; > 20% — 409', () => {
    const over = (i: DispatchCandidateInput) => {
      i.state.cash_on_hand = 450_000;
    };
    expect(decide(over, 'senior_dispatcher', null, 450_000)).toMatchObject({
      ok: false,
      statusCode: 409,
      code: CODES.CASH_LIMIT_EXCEEDED,
      max_override_pct: 20,
    });
    expect(
      decide(over, 'dispatcher', 'kassaga ketyapti', 450_000),
    ).toMatchObject({
      ok: false,
      statusCode: 403,
      code: CODES.CASH_OVERRIDE_FORBIDDEN,
    });
    expect(
      decide(over, 'senior_dispatcher', 'kassaga ketyapti', 450_000),
    ).toEqual({ ok: true, cash_override: true, overridden: ['cash_limit'] });
    // 560 000 + 100 000 > 600 000 (limit × 1,2)
    expect(
      decide(
        (i) => {
          i.state.cash_on_hand = 560_000;
        },
        'admin',
        'kassaga ketyapti',
        560_000,
      ),
    ).toMatchObject({
      ok: false,
      statusCode: 409,
      code: CODES.CASH_LIMIT_EXCEEDED,
    });
  });
});

describe('ball va tartib', () => {
  const weights = DISPATCH_SETTINGS_DEFAULTS;

  it('formula: w1·ETA_daq + w2·(5−reyting) + w3·bugun − w4·qabul', () => {
    expect(
      dispatchScore(
        {
          courier_id: '1',
          eta_seconds: 600,
          eta_source: 'straight_line',
          rating: 4,
          today_orders: 3,
          acceptance_rate: 0.5,
        },
        { ...weights, score_w_rating: 2 },
      ),
    ).toBe(10 + 2 + 3 - 2.5);
  });

  it('yaqinroq yaxshi; teng ETA — kam yuklangan; qabul foizi yuqori — oldin; teng — courier_id', () => {
    const ranked = rankDispatchCandidates(
      [
        {
          courier_id: '30',
          eta_seconds: 600,
          eta_source: 'yandex',
          rating: null,
          today_orders: 0,
          acceptance_rate: 1,
        },
        {
          courier_id: '10',
          eta_seconds: 300,
          eta_source: 'yandex',
          rating: null,
          today_orders: 5,
          acceptance_rate: 1,
        },
        {
          courier_id: '20',
          eta_seconds: 300,
          eta_source: 'yandex',
          rating: null,
          today_orders: 0,
          acceptance_rate: 0.2,
        },
        {
          courier_id: '5',
          eta_seconds: 300,
          eta_source: 'yandex',
          rating: null,
          today_orders: 0,
          acceptance_rate: 1,
        },
        {
          courier_id: '4',
          eta_seconds: 300,
          eta_source: 'yandex',
          rating: null,
          today_orders: 0,
          acceptance_rate: 1,
        },
      ],
      weights,
    );
    expect(ranked.map((item) => item.courier_id)).toEqual([
      '4',
      '5',
      '20',
      '10',
      '30',
    ]);
  });

  it('to‘g‘ri chiziq ETA — transport tezligi, ×1,4', () => {
    expect(straightLineEtaSeconds(1_000, 'bike')).toBe(350);
    expect(straightLineEtaSeconds(1_000, 'foot')).toBe(1077);
    expect(straightLineEtaSeconds(1_000, null)).toBe(350);
  });
});

describe('radius jadvali va vaqtlar', () => {
  const steps = DISPATCH_SETTINGS_DEFAULTS.radius_steps_m;
  const plan = (
    radiusM: number,
    radiusAttempts: number,
    noCandidates = false,
  ) =>
    planDispatchRadius({
      radiusM,
      radiusAttempts,
      steps,
      attemptsPerRadius: 3,
      noCandidates,
    });

  it('3 km da 3 taklifgacha qoladi, 3-dan keyin 5 km, keyin 8 km, 8 km da qoladi', () => {
    expect(plan(3_000, 0)).toMatchObject({ radius_m: 3_000, expanded: false });
    expect(plan(3_000, 2)).toMatchObject({ radius_m: 3_000, expanded: false });
    expect(plan(3_000, 3)).toEqual({
      radius_m: 5_000,
      radius_attempts: 0,
      expanded: true,
      at_max: false,
    });
    expect(plan(5_000, 3)).toEqual({
      radius_m: 8_000,
      radius_attempts: 0,
      expanded: true,
      at_max: true,
    });
    expect(plan(8_000, 9)).toMatchObject({
      radius_m: 8_000,
      expanded: false,
      at_max: true,
    });
  });

  it('nomzod yo‘q — kutmasdan keyingi bosqich', () => {
    expect(plan(3_000, 0, true)).toMatchObject({
      radius_m: 5_000,
      expanded: true,
    });
    expect(plan(8_000, 0, true)).toMatchObject({
      radius_m: 8_000,
      expanded: false,
    });
  });

  it('eskalatsiya: standart +10 daq, tezkor +5 daq', () => {
    expect(
      dispatchEscalateAt(NOW, 'standard', DISPATCH_SETTINGS_DEFAULTS),
    ).toEqual(new Date(NOW.getTime() + 10 * 60_000));
    expect(
      dispatchEscalateAt(NOW, 'express', DISPATCH_SETTINGS_DEFAULTS),
    ).toEqual(new Date(NOW.getTime() + 5 * 60_000));
  });

  it('taklif oynasi: Toshkent 20:59 — ochiq, 21:00 — yopiq', () => {
    const calendar = { work_end: 21 * 60 };
    expect(
      dispatchOfferWindowOpen(new Date('2026-12-23T15:59:00Z'), calendar),
    ).toBe(true);
    expect(
      dispatchOfferWindowOpen(new Date('2026-12-23T16:00:00Z'), calendar),
    ).toBe(false);
  });
});

describe('ish surati va sozlamalar', () => {
  const snapshot: CityDispatchSnapshot = {
    order_id: '1201',
    market_id: '11',
    city_status: 'searching',
    service_level: 'express',
    size_class: 'M',
    pickup_point_id: '3',
    pickup_lat: 41.3,
    pickup_lng: 69.25,
    pickup_district_id: null,
    dropoff_lat: 41.32,
    dropoff_lng: 69.27,
    dropoff_district_id: '9',
    payment_method: 'prepaid',
    fee_payer: 'recipient',
    cod_amount: 19_000,
    declared_value: 250_000,
    is_food: true,
    distance_m: 4_100,
    delivery_fee: 19_000,
    created_at: NOW.toISOString(),
  };

  it('surat → ish: xavf = max(COD, e’lon), oziq-ovqat → issiqlik sumkasi, tezkor ustun', () => {
    expect(dispatchJobFromSnapshot(snapshot)).toMatchObject({
      order_id: '1201',
      priority: 1,
      cod_amount: 19_000,
      max_cash_exposure: 250_000,
      requires_thermo: true,
      distance_m: 4_100,
      created_at: NOW,
    });
    expect(isCompleteDispatchSnapshot(snapshot)).toBe(true);
    expect(isCompleteDispatchSnapshot({ order_id: '1', market_id: '1' })).toBe(
      false,
    );
  });

  it('daromad surati: masofalar va qo‘lga oladigan naqd (tarif komponentlari hali yo‘q)', () => {
    const job = dispatchJobFromSnapshot(snapshot);
    expect(
      buildDispatchEarningSnapshot({ job, pickupDistanceM: 1_200 }),
    ).toEqual({
      currency: 'UZS',
      status: 'tariff_pending',
      amount: null,
      components: {},
      pickup_distance_m: 1_200,
      route_distance_m: 4_100,
      service_level: 'express',
      cash_to_collect: 19_000,
    });
    expect(
      dispatchRouteDistanceM({ ...job, distance_m: null }),
    ).toBeGreaterThan(2_000);
  });

  it('PR-B sozlamalari: sukut, chegaradan tashqari — sukut, radius ro‘yxati tekshiriladi', () => {
    const parsed = parseDispatchSettings({
      offer_ttl_seconds: 45,
      escalate_express_minutes: 0,
      radius_steps_m: [2_000, 4_000, 6_000, 9_000],
    });
    expect(parsed.offer_ttl_seconds).toBe(45);
    expect(parsed.escalate_express_minutes).toBe(5);
    expect(parsed.radius_steps_m).toEqual([2_000, 4_000, 6_000, 9_000]);
    expect(
      parseDispatchSettings({ radius_steps_m: [5_000, 3_000] }).radius_steps_m,
    ).toEqual([3_000, 5_000, 8_000]);
    expect(
      parseDispatchSettings({ radius_steps_m: [] }).radius_steps_m,
    ).toEqual([3_000, 5_000, 8_000]);
  });
});
