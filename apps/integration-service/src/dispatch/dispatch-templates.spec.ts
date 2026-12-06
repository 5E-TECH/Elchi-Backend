import { createHmac } from 'crypto';
import {
  buildCancelRequest,
  buildCreateRequest,
  defaultInboundStatusMapping,
  DispatchConfigError,
  dispatchTemplateOf,
  extractTemplateWebhookRef,
  generateWebhookSecret,
  normalizeDispatchConfig,
  parcelFromOrder,
  parseCreateResponse,
  readinessChecklist,
  signElchiStandardWebhook,
  templateStatusQuery,
  verifyTemplateSignature,
} from './dispatch-templates';

/**
 * 2-xil yetkazuvchi shablonlari (2026-12-03) — sof funksiyalar.
 * LDG qismi BeePost `server/src/api/ldg-cargo/` dan ko'chirilgan; testlar
 * o'sha kontraktni (so'rov tanasi, javob envelope'i, status lug'ati, imzo)
 * mahkamlaydi.
 */

const ORDER = {
  id: '58501',
  order_number: 100042,
  total_price: 500000,
  paid_online_amount: 50000,
  where_deliver: 'address',
  address: 'Chilonzor 5',
  comment: 'Eshik oldida',
  qr_code_token: 'QR-TOKEN-1',
  customer: {
    name: 'Ali Valiyev',
    phone_number: '+998901112233',
    extra_number: '+998939998877',
  },
  region: { name: 'Andijon', sato_code: '1703' },
  district: { name: 'Asaka', sato_code: '1703203' },
  items: [
    { product_name: 'Telefon', quantity: 2 },
    { product_name: 'Quloqchin', quantity: 1 },
  ],
};

const LDG_CFG = {
  template: 'ldg' as const,
  tenant_domain: 'elchi',
  sender: {
    name: 'Elchi Pochta',
    phone: '+998712000000',
    region_soato: '1726',
    district_soato: '1726294',
    address: 'Chilonzor 9',
  },
  package_defaults: { weight_kg: 2 },
};

describe('parcelFromOrder', () => {
  it('COD = total − paid_online, SOATO satr, uyga/markazga', () => {
    const p = parcelFromOrder('58501', ORDER);
    expect(p.cod_amount).toBe(450000);
    expect(p.region_soato).toBe('1703');
    expect(p.district_soato).toBe('1703203');
    expect(p.delivery_type).toBe('home');
    expect(p.items).toEqual([
      { name: 'Telefon', quantity: 2 },
      { name: 'Quloqchin', quantity: 1 },
    ]);
    expect(
      parcelFromOrder('1', { ...ORDER, where_deliver: 'center' }).delivery_type,
    ).toBe('center');
  });

  it("total_price yo'q — COD o'ylab topilmaydi (null)", () => {
    expect(
      parcelFromOrder('1', { ...ORDER, total_price: null }).cod_amount,
    ).toBeNull();
  });

  it("noto'g'ri SOATO (uzunligi) — null", () => {
    const p = parcelFromOrder('1', {
      ...ORDER,
      region: { sato_code: '17' },
      district: { sato_code: 'abc' },
    });
    expect(p.region_soato).toBeNull();
    expect(p.district_soato).toBeNull();
  });
});

describe('LDG — so‘rov va javob (BeePost kontrakti)', () => {
  const parcel = parcelFromOrder('58501', ORDER);

  it('POST /orders: sarlavhalar, jo‘natuvchi, qabul qiluvchi, paket, to‘lov', () => {
    const req = buildCreateRequest('ldg', LDG_CFG, parcel, 'elchi-58501-k1', {
      api_key: 'test_pk_123',
    });
    expect(req.method).toBe('POST');
    expect(req.endpoint).toBe('/orders');
    expect(req.headers).toMatchObject({
      'X-API-Key': 'test_pk_123',
      'X-Tenant-Domain': 'elchi',
      'Idempotency-Key': 'elchi-58501-k1',
    });
    const body = req.body as Record<string, any>;
    expect(body.external_order_id).toBe('58501');
    expect(body.sender).toEqual({
      name: 'Elchi Pochta',
      phone: '+998712000000',
      region_soato: '1726',
      district_soato: '1726294',
      address: 'Chilonzor 9',
    });
    expect(body.receiver).toMatchObject({
      name: 'Ali Valiyev',
      phone: '+998901112233',
      region_soato: '1703',
      district_soato: '1703203',
      address: 'Chilonzor 5',
    });
    // SOATO — SATR (LDG talabi).
    expect(typeof body.receiver.region_soato).toBe('string');
    expect(body.package).toMatchObject({
      barcode: 'QR-TOKEN-1',
      weight: 2,
      length: 30,
      width: 20,
      height: 10,
      seats: 1,
      description: 'Telefon x2, Quloqchin x1',
      declared_value: 500000,
    });
    // fix3c: mijozdan onlayn to'langanidan tashqari qismi.
    expect(body.payment).toEqual({ payer_type: 'sender', cod_amount: 450000 });
    expect(body.comment).toBe('Eshik oldida');
  });

  it('sinov rejimi + sandbox_api_url — bosh manzil almashadi', () => {
    const req = buildCreateRequest(
      'ldg',
      {
        ...LDG_CFG,
        sandbox: true,
        sandbox_api_url: 'https://sandbox.fcargo.uz/api/client/v1',
      },
      parcel,
      'k',
      { api_key: 'test_pk_1' },
    );
    expect(req.base_url).toBe('https://sandbox.fcargo.uz/api/client/v1');
  });

  it("jo'natuvchi / tenant / kalit / SOATO yo'q — DispatchConfigError", () => {
    expect(() =>
      buildCreateRequest('ldg', { ...LDG_CFG, sender: {} }, parcel, 'k', {
        api_key: 'x',
      }),
    ).toThrow(DispatchConfigError);
    expect(() =>
      buildCreateRequest(
        'ldg',
        { ...LDG_CFG, tenant_domain: undefined },
        parcel,
        'k',
        { api_key: 'x' },
      ),
    ).toThrow(/tenant/);
    expect(() =>
      buildCreateRequest('ldg', LDG_CFG, parcel, 'k', { api_key: null }),
    ).toThrow(/API kalit/);
    expect(() =>
      buildCreateRequest(
        'ldg',
        LDG_CFG,
        { ...parcel, district_soato: null },
        'k',
        { api_key: 'x' },
      ),
    ).toThrow(/SOATO/);
  });

  it('javob envelope: data.order_id / tracking / status.code', () => {
    expect(
      parseCreateResponse('ldg', {
        success: true,
        data: {
          order_id: 29,
          external_order_id: '58501',
          tracking_number: 'PKGPY18N0YR',
          status: { code: 'created', name: null },
        },
      }),
    ).toEqual({
      external_ref: '29',
      tracking_number: 'PKGPY18N0YR',
      status: 'created',
    });
    // ichma-ich shakl
    expect(
      parseCreateResponse('ldg', {
        data: { order: { id: 7, tracking_number: 'T7' } },
      }),
    ).toMatchObject({ external_ref: '7', tracking_number: 'T7' });
  });

  it('`success: false` — rad etilgan (2xx bo‘lsa ham)', () => {
    expect(
      parseCreateResponse('ldg', { success: false, message: 'bad soato' })
        .rejected,
    ).toBe('bad soato');
  });

  it('bekor: POST /orders/{id}/cancel; raqam yo‘q — null', () => {
    const req = buildCancelRequest(
      'ldg',
      LDG_CFG,
      { external_ref: '29', tracking_number: 'T', order_id: '58501' },
      { api_key: 'k' },
      'order_cancelled',
    );
    expect(req).toMatchObject({
      method: 'POST',
      endpoint: '/orders/29/cancel',
    });
    expect(req?.headers['X-API-Key']).toBe('k');
    expect(
      buildCancelRequest(
        'ldg',
        LDG_CFG,
        { external_ref: null, tracking_number: 'T', order_id: '1' },
        { api_key: 'k' },
        'x',
      ),
    ).toBeNull();
  });

  it('solishtiruvchi: GET /orders/{{external_ref}} → data.status.code', () => {
    expect(templateStatusQuery('ldg', LDG_CFG, { api_key: 'k' })).toMatchObject(
      {
        endpoint: '/orders/{{external_ref}}',
        status_path: 'data.status.code',
      },
    );
    expect(templateStatusQuery('ldg', LDG_CFG, { api_key: null })).toBeNull();
  });
});

describe('LDG status lug‘ati (dizayn carrier2-new)', () => {
  const map = defaultInboundStatusMapping('ldg')!;
  it.each([
    ['CREATED', 'on the road', undefined],
    ['NEW', 'on the road', undefined],
    ['RECEIVED', 'waiting', 'receive'],
    ['IN_TRANSIT', 'waiting', 'receive'],
    ['OUT_FOR_DELIVERY', 'waiting', 'receive'],
    ['8', 'waiting', 'receive'],
    ['DELIVERED', 'sold', 'sell'],
    ['RETURNED', 'cancelled (sent)', 'return_to_sender'],
    ['CANCELLED', 'cancelled', 'cancel'],
  ])('%s → %s (%s)', (code, status, action) => {
    expect(map[code]).toEqual(action ? { status, action } : { status });
  });

  it('CLOSED hech qachon yozilmaydi (faqat skanerdan)', () => {
    expect(Object.values(map).map((v) => v.status)).not.toContain('closed');
  });
});

describe('Elchi standarti — so‘rov/javob/lug‘at', () => {
  const cfg = {
    template: 'elchi_standard' as const,
    sender: { name: 'Elchi', phone: '+998712000000' },
  };
  const parcel = parcelFromOrder('58501', ORDER);

  it('POST /shipments: Bearer, Idempotency-Key, hujjatdagi maydonlar', () => {
    const req = buildCreateRequest('elchi_standard', cfg, parcel, 'key-1', {
      api_key: 'their-key',
    });
    expect(req.endpoint).toBe('/shipments');
    expect(req.headers.Authorization).toBe('Bearer their-key');
    expect(req.headers['Idempotency-Key']).toBe('key-1');
    expect(req.headers['X-Elchi-Sandbox']).toBeUndefined();
    expect(req.body).toMatchObject({
      order_id: '58501',
      order_number: '100042',
      test: false,
      cod_amount: 450000,
      declared_value: 500000,
      currency: 'UZS',
      payer: 'sender',
      barcode: 'QR-TOKEN-1',
      receiver: {
        phone: '+998901112233',
        region: { soato: '1703', name: 'Andijon' },
        district: { soato: '1703203', name: 'Asaka' },
        delivery_type: 'home',
      },
    });
  });

  it('sinov rejimi: `test: true` va `X-Elchi-Sandbox: 1`', () => {
    const req = buildCreateRequest(
      'elchi_standard',
      { ...cfg, sandbox: true },
      parcel,
      'k',
      { api_key: 'x' },
    );
    expect((req.body as any).test).toBe(true);
    expect(req.headers['X-Elchi-Sandbox']).toBe('1');
  });

  it('javob: { external_ref, tracking_number } yoki { data: {...} }', () => {
    expect(
      parseCreateResponse('elchi_standard', {
        external_ref: 'A1',
        tracking_number: 'TRK1',
        status: 'created',
      }),
    ).toEqual({
      external_ref: 'A1',
      tracking_number: 'TRK1',
      status: 'created',
    });
    expect(
      parseCreateResponse('elchi_standard', { data: { external_ref: 'A2' } })
        .external_ref,
    ).toBe('A2');
  });

  it('bekor: POST /shipments/{ref}/cancel { order_id, reason }', () => {
    expect(
      buildCancelRequest(
        'elchi_standard',
        cfg,
        { external_ref: 'A 1', tracking_number: null, order_id: '58501' },
        { api_key: 'x' },
        'courier_changed',
      ),
    ).toMatchObject({
      endpoint: '/shipments/A%201/cancel',
      body: { order_id: '58501', reason: 'courier_changed' },
    });
  });

  it('lug‘at: 6 ta status', () => {
    expect(defaultInboundStatusMapping('elchi_standard')).toEqual({
      accepted: { status: 'waiting', action: 'receive' },
      in_transit: { status: 'waiting', action: 'receive' },
      out_for_delivery: { status: 'waiting', action: 'receive' },
      delivered: { status: 'sold', action: 'sell' },
      returned: { status: 'cancelled (sent)', action: 'return_to_sender' },
      cancelled: { status: 'cancelled', action: 'cancel' },
    });
    expect(defaultInboundStatusMapping('custom')).toBeNull();
  });
});

describe('Kiruvchi webhook maydonlari', () => {
  it('LDG: chuqur qidiruv (data.package.order_id, status.code, "8" son)', () => {
    const ref = extractTemplateWebhookRef('ldg', {
      id: 'evt_1',
      delivery_id: 'whd_1',
      type: 'package.status_changed',
      tenant: { id: 999 },
      data: {
        package: { order_id: 29, tracking_number: 'PKG1' },
        external_order_id: '58501',
        status: { code: 8 },
      },
    });
    expect(ref).toEqual({
      external_ref: '29',
      tracking_number: 'PKG1',
      order_id: '58501',
      status: '8',
      event: 'package.status_changed',
      test: false,
    });
  });

  it('LDG webhook.test — sinov xabari', () => {
    expect(
      extractTemplateWebhookRef('ldg', { type: 'webhook.test', data: {} }).test,
    ).toBe(true);
  });

  it('Elchi standarti: tekis maydonlar, status kichik harf', () => {
    expect(
      extractTemplateWebhookRef('elchi_standard', {
        event: 'shipment.status',
        external_ref: 'A1',
        tracking_number: 'T1',
        order_id: '58501',
        status: 'DELIVERED',
      }),
    ).toMatchObject({
      external_ref: 'A1',
      order_id: '58501',
      status: 'delivered',
      test: false,
    });
  });
});

describe('Imzo — qabul / rad', () => {
  const secret = 'whsec_test';
  const body = Buffer.from('{"event":"shipment.status","status":"delivered"}');
  const now = 1_764_763_200_000;
  const t = String(Math.floor(now / 1000));

  const ldgSig = (s: string, d: string, ts = t) =>
    createHmac('sha256', s)
      .update(Buffer.concat([Buffer.from(`${ts}.${d}.`), body]))
      .digest('hex');

  it('LDG: to‘g‘ri v1 — qabul', () => {
    const headers = {
      'x-fcargo-signature': `t=${t},d=whd_1,v1=${ldgSig(secret, 'whd_1')}`,
      'x-fcargo-delivery-id': 'whd_1',
    };
    expect(
      verifyTemplateSignature('ldg', {
        rawBody: body,
        headers,
        secret,
        nowMs: now,
      }),
    ).toEqual({ valid: true });
  });

  it('LDG: eski sekret (rotatsiya oynasi) v2 bilan — qabul', () => {
    const headers = {
      'x-fcargo-signature': `t=${t},d=whd_1,v1=deadbeef,v2=${ldgSig('old', 'whd_1')}`,
      'x-fcargo-delivery-id': 'whd_1',
    };
    expect(
      verifyTemplateSignature('ldg', {
        rawBody: body,
        headers,
        secret,
        previousSecret: 'old',
        nowMs: now,
      }).valid,
    ).toBe(true);
  });

  it.each([
    [
      "noto'g'ri sekret",
      {
        'x-fcargo-signature': `t=${t},d=whd_1,v1=${'a'.repeat(64)}`,
        'x-fcargo-delivery-id': 'whd_1',
      },
      'no_match',
    ],
    [
      'delivery id mos emas',
      {
        'x-fcargo-signature': `t=${t},d=whd_1,v1=${'a'.repeat(64)}`,
        'x-fcargo-delivery-id': 'whd_2',
      },
      'delivery_id_mismatch',
    ],
    ['sarlavha yo‘q', {}, 'header_incomplete'],
  ])('LDG rad: %s', (_n, headers, reason) => {
    expect(
      verifyTemplateSignature('ldg', {
        rawBody: body,
        headers: headers,
        secret,
        nowMs: now,
      }),
    ).toEqual({ valid: false, reason });
  });

  it('LDG rad: vaqt 5 daqiqadan eski (qayta yuborish)', () => {
    const old = String(Number(t) - 301);
    const headers = {
      'x-fcargo-signature': `t=${old},d=whd_1,v1=${ldgSig(secret, 'whd_1', old)}`,
      'x-fcargo-delivery-id': 'whd_1',
    };
    expect(
      verifyTemplateSignature('ldg', {
        rawBody: body,
        headers,
        secret,
        nowMs: now,
      }).reason,
    ).toBe('timestamp_out_of_tolerance');
  });

  it('Elchi standarti: HMAC(timestamp.body), `sha256=` prefiks ham', () => {
    const sig = signElchiStandardWebhook(secret, t, body.toString());
    for (const header of [sig, `sha256=${sig}`]) {
      expect(
        verifyTemplateSignature('elchi_standard', {
          rawBody: body,
          headers: { 'x-elchi-timestamp': t, 'x-elchi-signature': header },
          secret,
          nowMs: now,
        }).valid,
      ).toBe(true);
    }
  });

  it('Elchi standarti rad: tana o‘zgargan / vaqt eskirgan / sarlavha yo‘q', () => {
    const sig = signElchiStandardWebhook(secret, t, body.toString());
    expect(
      verifyTemplateSignature('elchi_standard', {
        rawBody: Buffer.from('{"status":"cancelled"}'),
        headers: { 'x-elchi-timestamp': t, 'x-elchi-signature': sig },
        secret,
        nowMs: now,
      }).reason,
    ).toBe('no_match');
    expect(
      verifyTemplateSignature('elchi_standard', {
        rawBody: body,
        headers: { 'x-elchi-timestamp': t, 'x-elchi-signature': sig },
        secret,
        nowMs: now + 301_000,
      }).reason,
    ).toBe('timestamp_out_of_tolerance');
    expect(
      verifyTemplateSignature('elchi_standard', {
        rawBody: body,
        headers: {},
        secret,
        nowMs: now,
      }).reason,
    ).toBe('header_incomplete');
  });

  it('generateWebhookSecret — whsec_ + 43 belgi, har safar boshqa', () => {
    const a = generateWebhookSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(generateWebhookSecret()).not.toBe(a);
  });
});

describe('normalizeDispatchConfig', () => {
  it('custom — eski maydonlar saqlanadi, template yo‘q bo‘lsa custom', () => {
    const cfg = normalizeDispatchConfig({
      endpoint: '/v1/orders',
      body_template: { a: '{{order_id}}' },
    });
    expect(cfg.endpoint).toBe('/v1/orders');
    expect(dispatchTemplateOf(cfg)).toBe('custom');
  });

  it('ldg — faqat shablon maydonlari, tahrirlashda USTIGA yoziladi', () => {
    const created = normalizeDispatchConfig({
      ...LDG_CFG,
      endpoint: '/ignored',
      payer_type: 'receiver',
    });
    expect(created).toMatchObject({
      template: 'ldg',
      tenant_domain: 'elchi',
      payer_type: 'receiver',
    });
    expect((created as Record<string, unknown>).endpoint).toBeUndefined();
    const patched = normalizeDispatchConfig(
      { auto_dispatch: false, sender: { phone: '+998710000000' } },
      created,
    );
    expect(patched).toMatchObject({
      template: 'ldg',
      tenant_domain: 'elchi',
      auto_dispatch: false,
      sender: { name: 'Elchi Pochta', phone: '+998710000000' },
    });
  });

  it.each([
    [{ template: 'dhl' }, /template/],
    [{ template: 'ldg', sender: { region_soato: '17' } }, /SOATO/],
    [{ template: 'ldg', package_defaults: { weight_kg: 0 } }, /weight_kg/],
    [{ template: 'ldg', payer_type: 'third' }, /payer_type/],
    [{ template: 'ldg', sandbox: 'yes' }, /sandbox/],
  ])('rad: %j', (raw, msg) => {
    expect(() => normalizeDispatchConfig(raw)).toThrow(msg);
  });
});

describe('readinessChecklist', () => {
  it('LDG: 7 band, sekret qiymati yo‘q — faqat bayroqlar', () => {
    const items = readinessChecklist({
      dispatch_config: LDG_CFG,
      has_api_key: true,
      has_webhook_secret: true,
      courier_user_id: null,
      is_active: true,
    });
    expect(items).toEqual([
      { key: 'api_key', ok: true },
      { key: 'tenant_domain', ok: true },
      { key: 'webhook_secret', ok: true },
      { key: 'courier_linked', ok: false },
      { key: 'sender', ok: true },
      { key: 'active', ok: true },
    ]);
  });
});
