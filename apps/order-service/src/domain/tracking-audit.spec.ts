import {
  buildTrackingAuditView,
  normalizeTrackingAudience,
  pairTrackingWithAudit,
  snapshotEditedFields,
  type TrackingAuditAnchor,
  type TrackingAuditLog,
} from './tracking-audit';

/** Prod #7175 (2026-12-01…03) — qisqartirilgan jurnal va tracking. */
const at = (iso: string) => new Date(`${iso}+05:00`);
const log = (
  over: Partial<TrackingAuditLog> & Pick<TrackingAuditLog, 'id' | 'action'>,
): TrackingAuditLog => ({
  entity_id: '7175',
  old_value: null,
  new_value: null,
  metadata: null,
  description: null,
  user_id: '2907',
  user_name: 'Ilhomjon',
  user_role: 'manager',
  trace_id: null,
  created_at: at('2026-12-01T21:17:43'),
  ...over,
});
const anchor = (
  key: string,
  action: string,
  to_status: string,
  iso: string,
): TrackingAuditAnchor => ({
  key,
  order_id: '7175',
  action,
  to_status,
  created_at_ms: at(iso).getTime(),
});

const ua =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

const logs7175: TrackingAuditLog[] = [
  log({
    id: '1',
    action: 'order.sell',
    created_at: at('2026-12-01T21:17:43'),
    old_value: { status: 'waiting' },
    new_value: { status: 'sold', to_be_paid: 765000, paid_amount: 0 },
    metadata: { ip: '188.113.215.57', user_agent: ua, total_price: 820000 },
    description: "Buyurtma #7175 sotildi — 820 000 so'm",
    trace_id: 't-sell',
  }),
  log({
    id: '2',
    action: 'order.rollback',
    created_at: at('2026-12-03T19:52:06'),
    old_value: { status: 'sold' },
    new_value: { status: 'waiting' },
    metadata: {
      ip: '2a05:45c2:2148:8b01:dd7d:3a55:dcd:9ee1',
      user_agent: ua,
      device_name: 'Kompyuter',
    },
    trace_id: 't-rb',
  }),
  log({
    id: '3',
    action: 'order.partly_sell',
    created_at: at('2026-12-03T19:52:38'),
    old_value: { status: 'waiting', total_price: 820000 },
    new_value: { status: 'sold', total_price: 420000 },
    metadata: { ip: '2a05:45c2:2148:8b01:dd7d:3a55:dcd:9ee1', user_agent: ua },
    description: "Buyurtma #7175 qisman sotildi — 420 000 so'm",
    trace_id: 't-ps',
  }),
  // Tracking'da yo'q: manzil tahriri.
  log({
    id: '4',
    action: 'updated',
    created_at: at('2026-11-30T23:17:11'),
    old_value: { address: 'eski' },
    new_value: { address: 'jahon bozori' },
    user_id: '32',
    user_name: 'Nozim',
    user_role: 'registrator',
  }),
];

const anchors7175 = [
  anchor('s', 'sold', 'sold', '2026-12-01T21:17:43'),
  anchor('r', 'rollback', 'waiting', '2026-12-03T19:52:05'),
  anchor('p', 'partly_sold', 'sold', '2026-12-03T19:52:38'),
];

describe('tracking-audit (ega 2026-12-07, #7175)', () => {
  it("har tracking hodisasiga o'z jurnal qatorini bog'laydi; tahrir — alohida", () => {
    const { paired, unpaired } = pairTrackingWithAudit(anchors7175, logs7175);
    expect(paired.get('s')?.map((l) => l.id)).toEqual(['1']);
    expect(paired.get('r')?.map((l) => l.id)).toEqual(['2']);
    expect(paired.get('p')?.map((l) => l.id)).toEqual(['3']);
    expect(unpaired.map((l) => l.id)).toEqual(['4']);
  });

  it("qisman sotuv: narx 820 000 → 420 000; admin IP va qurilmani ko'radi", () => {
    const { paired } = pairTrackingWithAudit(anchors7175, logs7175);
    const view = buildTrackingAuditView(paired.get('p')!, 'full');
    expect(view?.changes).toEqual([
      { field: 'total_price', old: 820000, new: 420000 },
    ]);
    expect(view?.user_name).toBe('Ilhomjon');
    expect(view?.client?.ip).toBe('2a05:45c2:2148:8b01:dd7d:3a55:dcd:9ee1');
    expect(view?.client?.user_agent).toBe(ua);
  });

  it("sotuv: to'lanishi kerak va metadata'dagi umumiy narx ko'rinadi", () => {
    const { paired } = pairTrackingWithAudit(anchors7175, logs7175);
    const view = buildTrackingAuditView(paired.get('s')!, 'staff');
    expect(view?.changes).toEqual(
      expect.arrayContaining([
        { field: 'to_be_paid', old: null, new: 765000 },
        { field: 'total_price', old: null, new: 820000 },
      ]),
    );
    // Xodim (menejer/kuryer) — IP/qurilmasiz.
    expect(view && 'client' in view).toBe(false);
  });

  it("market/logist (external) — audit yo'q", () => {
    expect(buildTrackingAuditView(logs7175, 'external')).toBeNull();
    expect(normalizeTrackingAudience(undefined)).toBe('external');
    expect(normalizeTrackingAudience('full')).toBe('full');
    expect(normalizeTrackingAudience('admin')).toBe('external');
  });

  it("bir xil holat ikki marta (sotildi → qaytarildi → sotildi) — har biri o'z vaqtidagisini oladi", () => {
    const { paired } = pairTrackingWithAudit(
      [
        anchor('p', 'sold', 'sold', '2026-12-03T19:52:38'),
        anchor('s', 'sold', 'sold', '2026-12-01T21:17:43'),
      ],
      [
        log({
          id: 'a',
          action: 'status_change',
          new_value: { status: 'sold' },
          created_at: at('2026-12-01T21:17:44'),
        }),
        log({
          id: 'b',
          action: 'status_change',
          new_value: { status: 'sold' },
          created_at: at('2026-12-03T19:52:39'),
        }),
      ],
    );
    expect(paired.get('s')?.map((l) => l.id)).toEqual(['a']);
    expect(paired.get('p')?.map((l) => l.id)).toEqual(['b']);
  });

  it("vaqt oynasidan tashqaridagi va boshqa buyurtmaning qatori bog'lanmaydi", () => {
    const { paired, unpaired } = pairTrackingWithAudit(
      [anchor('s', 'sold', 'sold', '2026-12-01T21:17:43')],
      [
        log({
          id: 'far',
          action: 'order.sell',
          created_at: at('2026-12-01T21:20:00'),
        }),
        log({ id: 'other', action: 'order.sell', entity_id: '7176' }),
      ],
    );
    expect(paired.size).toBe(0);
    expect(unpaired.map((l) => l.id)).toEqual(['far', 'other']);
  });

  it("bir trace'dagi qo'shimcha qatorlar (kuryer biriktirish) shu hodisaga qo'shiladi", () => {
    const { paired, unpaired } = pairTrackingWithAudit(
      [anchor('w', 'waiting', 'waiting', '2026-12-01T21:06:09')],
      [
        log({
          id: 'st',
          action: 'status_change',
          new_value: { status: 'waiting' },
          created_at: at('2026-12-01T21:06:09'),
          trace_id: 'T',
        }),
        log({
          id: 'up',
          action: 'updated',
          old_value: { courier_id: null },
          new_value: { courier_id: '55', assigned_at: 'x' },
          created_at: at('2026-12-01T21:06:10'),
          trace_id: 'T',
        }),
      ],
    );
    expect(unpaired).toEqual([]);
    const view = buildTrackingAuditView(paired.get('w')!, 'staff');
    expect(view?.changes).toEqual([
      { field: 'courier_id', old: null, new: '55' },
    ]);
  });
});

describe('pairTrackingWithAudit — universal qabul (staging 2026-12-22)', () => {
  it("logistics tahriri (kuryer → HQ) skaner qatoriga bog'lanadi — alohida «tahrirladi» qatori yo'q", () => {
    const { paired, unpaired } = pairTrackingWithAudit(
      [
        anchor(
          'scan',
          'cancelled_hq_scan_received',
          'cancelled',
          '2026-12-01T21:17:43',
        ),
      ],
      [
        log({
          id: 'up',
          action: 'updated',
          old_value: { courier_id: '721', branch_id: '1' },
          new_value: { courier_id: null, branch_id: '1' },
          metadata: {
            note: 'Bosh ofis bekor buyurtmani kuryerdan skaner bilan qabul qildi (pochtasiz)',
          },
          created_at: at('2026-12-01T21:17:43'),
        }),
      ],
    );
    expect(unpaired).toEqual([]);
    const view = buildTrackingAuditView(paired.get('scan')!, 'staff');
    expect(view?.changes).toEqual([
      { field: 'courier_id', old: '721', new: null },
    ]);
  });

  it("boshqa buyurtmadagi yoki vaqt oynasidan tashqaridagi tahrir bog'lanmaydi", () => {
    const { paired, unpaired } = pairTrackingWithAudit(
      [
        anchor(
          'scan',
          'cancelled_hq_scan_received',
          'cancelled',
          '2026-12-01T21:17:43',
        ),
      ],
      [
        log({ id: 'other', action: 'updated', entity_id: '7176' }),
        log({
          id: 'later',
          action: 'updated',
          created_at: at('2026-12-01T21:30:00'),
        }),
      ],
    );
    expect(paired.size).toBe(0);
    expect(unpaired.map((l) => l.id)).toEqual(['other', 'later']);
  });
});

describe('pairTrackingWithAudit — bitta trace, ikki hodisa (staging #504)', () => {
  // Filial pochtani qabul qilib, shu so'rovning o'zida qisman sotgan.
  const logs504: TrackingAuditLog[] = [
    log({
      id: '1344',
      entity_id: '504',
      action: 'status_change',
      old_value: { status: 'on the road' },
      new_value: { status: 'waiting', branch_id: '10' },
      created_at: at('2026-11-16T17:40:57.937'),
      trace_id: 'e32dc39c',
    }),
    log({
      id: '1345',
      entity_id: '504',
      action: 'order.partly_sell',
      old_value: { status: 'waiting', total_price: 120000 },
      new_value: { status: 'sold', total_price: 100000 },
      created_at: at('2026-11-16T17:40:59.189'),
      trace_id: 'e32dc39c',
    }),
  ];
  const anchors504: TrackingAuditAnchor[] = [
    {
      key: 'recv',
      order_id: '504',
      action: 'post_received',
      to_status: 'waiting',
      created_at_ms: at('2026-11-16T17:40:57.862').getTime(),
    },
    {
      key: 'ps',
      order_id: '504',
      action: 'partly_sold',
      to_status: 'sold',
      created_at_ms: at('2026-11-16T17:40:59.033').getTime(),
    },
  ];

  it("qisman sotuv qatori «qabul qilindi» ga emas, «qisman sotildi» ga bog'lanadi", () => {
    const { paired, unpaired } = pairTrackingWithAudit(anchors504, logs504);
    expect(paired.get('recv')?.map((l) => l.id)).toEqual(['1344']);
    expect(paired.get('ps')?.map((l) => l.id)).toEqual(['1345']);
    expect(unpaired).toEqual([]);
    expect(buildTrackingAuditView(paired.get('ps')!, 'staff')?.changes).toEqual(
      [{ field: 'total_price', old: 120000, new: 100000 }],
    );
    // Qabulda faqat filial (gateway uni ochiladigan karta qiladi); narx yo'q.
    expect(
      buildTrackingAuditView(paired.get('recv')!, 'staff')?.changes,
    ).toEqual([{ field: 'branch_id', old: null, new: '10' }]);
  });

  it("trace'dagi mos fe'lsiz qator (sotuvdagi holat yozuvi) — o'zi mos hodisaga", () => {
    const { paired } = pairTrackingWithAudit(anchors504, [
      ...logs504,
      log({
        id: '1346',
        entity_id: '504',
        action: 'status_change',
        new_value: { status: 'sold' },
        created_at: at('2026-11-16T17:40:59.200'),
        trace_id: 'e32dc39c',
      }),
    ]);
    expect(paired.get('ps')?.map((l) => l.id)).toEqual(['1345', '1346']);
    expect(paired.get('recv')?.map((l) => l.id)).toEqual(['1344']);
  });
});

describe('buildTrackingAuditView — texnik maydonlar (staging #469)', () => {
  it("saqlovchi/manba/partiya belgilari ko'rinmaydi; market, mijoz, pochta, filial id'lari va summa — ko'rinadi", () => {
    const view = buildTrackingAuditView(
      [
        log({
          id: 'c',
          entity_id: '469',
          action: 'created',
          new_value: {
            source: 'internal',
            branch_id: '1',
            market_id: '512',
            customer_id: '528',
            total_price: 1000000,
            fulfillment_source: 'HQ',
          },
        }),
        log({
          id: 's',
          entity_id: '469',
          action: 'status_change',
          new_value: {
            post_id: '99',
            branch_id: '10',
            holder_type: 'BRANCH',
            holder_branch_id: '10',
            return_requested: false,
            courier_id: '55',
          },
        }),
      ],
      'staff',
    );
    expect(view?.changes).toEqual([
      { field: 'branch_id', old: null, new: '10' },
      { field: 'market_id', old: null, new: '512' },
      { field: 'customer_id', old: null, new: '528' },
      { field: 'total_price', old: null, new: 1000000 },
      { field: 'post_id', old: null, new: '99' },
      { field: 'courier_id', old: null, new: '55' },
    ]);
  });
});

describe('snapshotEditedFields', () => {
  it("faqat haqiqatan o'zgarayotgan maydonlarning eski qiymati", () => {
    const order = {
      total_price: '820000.00',
      address: 'eski',
      comment: null,
      district_id: '12',
      items: [{ id: 1 }],
    };
    expect(
      snapshotEditedFields(order, {
        total_price: 820000, // o'zgarmagan (satr va son)
        address: 'yangi',
        comment: undefined,
        district_id: '14',
        items: [],
        unknown_field: 1,
      }),
    ).toEqual({ address: 'eski', district_id: 12 });
  });
});
