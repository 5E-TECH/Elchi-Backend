import {
  CARRIER_COURIER_STATUS_DEFAULTS,
  CARRIER_STATUS_MAP_MAX_ENTRIES,
  lookupCarrierStatusAction,
  parseCarrierStatusMap,
  sanitizeCarrierStatusMap,
} from './carrier-status-map';
import {
  carrierRequestKind,
  sanitizeCarrierLogMessage,
} from './carrier-request-log';

/**
 * Carrier «status lug'ati» (2026-12-03): admin tekshiruvi qat'iy (xato — 400),
 * ish vaqtidagi o'qish yumshoq (yaroqsiz qator tashlanadi, hech qachon throw
 * qilmaydi), qidiruv faqat O'Z kalitlari bo'yicha.
 */
describe("carrier status lug'ati — parseCarrierStatusMap (admin)", () => {
  it('⭐ kalit trim + kichik harf; ruxsat etilgan amallar saqlanadi', () => {
    expect(
      parseCarrierStatusMap({
        ' Completed ': 'sold',
        '4': 'cancelled',
        DELIVERED: 'sold',
        returned: 'rollback',
        pending: 'ack',
      }),
    ).toEqual({
      map: {
        completed: 'sold',
        '4': 'cancelled',
        delivered: 'sold',
        returned: 'rollback',
        pending: 'ack',
      },
      errors: [],
    });
  });

  it('null va {} — standart lug‘at (null)', () => {
    expect(parseCarrierStatusMap(null)).toEqual({ map: null, errors: [] });
    expect(parseCarrierStatusMap({})).toEqual({ map: null, errors: [] });
  });

  it('⭐ yaroqsiz: noma’lum amal, partly_sold, bo‘sh/uzun kalit, takror, massiv — xato, map null', () => {
    for (const bad of [
      { completed: 'paid' },
      { completed: 'partly_sold' },
      { completed: 12 },
      { '   ': 'sold' },
      { ['x'.repeat(33)]: 'sold' },
      { Completed: 'sold', completed: 'cancelled' },
      { 'a\nb': 'sold' },
      ['sold'],
      'completed=sold',
      42,
    ]) {
      const res = parseCarrierStatusMap(bad);
      expect(res.map).toBeNull();
      expect(res.errors.length).toBeGreaterThan(0);
    }
  });

  it(`${CARRIER_STATUS_MAP_MAX_ENTRIES} tadan ko‘p qator — xato`, () => {
    const big = Object.fromEntries(
      Array.from({ length: CARRIER_STATUS_MAP_MAX_ENTRIES + 1 }, (_, i) => [
        `s${i}`,
        'sold',
      ]),
    );
    expect(parseCarrierStatusMap(big).errors).toEqual([
      `status_map ${CARRIER_STATUS_MAP_MAX_ENTRIES} ta qatordan oshmasin`,
    ]);
    const ok = Object.fromEntries(
      Array.from({ length: CARRIER_STATUS_MAP_MAX_ENTRIES }, (_, i) => [
        `s${i}`,
        'ack',
      ]),
    );
    expect(parseCarrierStatusMap(ok).errors).toEqual([]);
  });

  it('`__proto__` / `constructor` kalitlari prototipga tegmaydi', () => {
    const parsed = parseCarrierStatusMap(
      JSON.parse('{"__proto__":"sold","constructor":"ack"}'),
    );
    expect(parsed.errors).toEqual([]);
    expect(Object.getPrototypeOf(parsed.map)).toBe(Object.prototype);
    expect(Object.keys(parsed.map ?? {}).sort()).toEqual([
      '__proto__',
      'constructor',
    ]);
  });
});

describe('sanitizeCarrierStatusMap (ish vaqti, gateway principal)', () => {
  it('yaroqsiz qatorlar tashlanadi, qolgani ishlaydi; hech narsa qolmasa null', () => {
    expect(
      sanitizeCarrierStatusMap({ Completed: 'sold', bad: 'paid', '': 'sold' }),
    ).toEqual({ completed: 'sold' });
    expect(sanitizeCarrierStatusMap({ bad: 'paid' })).toBeNull();
    expect(sanitizeCarrierStatusMap(null)).toBeNull();
    expect(sanitizeCarrierStatusMap(undefined)).toBeNull();
    expect(sanitizeCarrierStatusMap('x')).toBeNull();
    expect(sanitizeCarrierStatusMap(['sold'])).toBeNull();
  });
});

describe('lookupCarrierStatusAction', () => {
  it('⭐ standart lug‘at: 12/7/1 va so‘zlar', () => {
    const d = CARRIER_COURIER_STATUS_DEFAULTS;
    expect(lookupCarrierStatusAction(d, '12')).toBe('sold');
    expect(lookupCarrierStatusAction(d, '7')).toBe('cancelled');
    expect(lookupCarrierStatusAction(d, '1')).toBe('ack');
    expect(lookupCarrierStatusAction(d, 'completed')).toBe('sold');
    expect(lookupCarrierStatusAction(d, 'returned')).toBe('rollback');
  });

  it('⭐ prototip kalitlari (constructor, toString, __proto__) — topilmadi', () => {
    const d = CARRIER_COURIER_STATUS_DEFAULTS;
    for (const key of [
      'constructor',
      'toString',
      '__proto__',
      'hasOwnProperty',
    ]) {
      expect(lookupCarrierStatusAction(d, key)).toBeNull();
    }
  });
});

describe("carrier so'rovlar jurnali — yordamchilar", () => {
  it('⭐ yo‘l naqshidan amal turi (root, /carrier, /v1)', () => {
    expect(carrierRequestKind('POST', '/auth/token')).toBe('token');
    expect(carrierRequestKind('POST', '/carrier/auth/token')).toBe('token');
    expect(carrierRequestKind('POST', '/v1/qrorder/find')).toBe('qr');
    expect(carrierRequestKind('POST', '/orderstatus/update')).toBe('status');
    expect(carrierRequestKind('POST', '/carrier/orders/:id/status')).toBe(
      'status',
    );
    expect(carrierRequestKind('POST', '/carrier/scan')).toBe('scan');
    expect(carrierRequestKind('POST', '/carrier/returns')).toBe('returns');
    expect(carrierRequestKind('GET', '/carrier/orders')).toBe('orders');
    expect(carrierRequestKind('GET', '/carrier/cashbox?from=1')).toBe(
      'cashbox',
    );
    expect(carrierRequestKind('POST', '/payment/update')).toBe('payment');
    expect(carrierRequestKind('POST', '/carrier/debt/update')).toBe('debt');
    expect(carrierRequestKind('GET', '/carrier/ping')).toBe('ping');
    expect(carrierRequestKind('GET', '/carrier/unknown')).toBe('other');
  });

  it('⭐ xabar: telefon yashiriladi, bir qator, ≤ 300 belgi', () => {
    expect(
      sanitizeCarrierLogMessage('Mijoz +998 90 123-45-67 javob bermadi'),
    ).toBe('Mijoz *** javob bermadi');
    expect(sanitizeCarrierLogMessage('tel 901234567\nikkinchi')).toBe(
      'tel *** ikkinchi',
    );
    // Buyurtma raqami (qisqa) yashirilmaydi.
    expect(sanitizeCarrierLogMessage('#58410 qabul qilindi')).toBe(
      '#58410 qabul qilindi',
    );
    const long = sanitizeCarrierLogMessage('x'.repeat(500));
    expect(long).toHaveLength(300);
    expect(sanitizeCarrierLogMessage('   ')).toBeNull();
    expect(sanitizeCarrierLogMessage(42)).toBeNull();
  });
});
