import {
  PARTNER_KINDS,
  PARTNER_STATUS_MAP_CATALOG,
  PARTNER_STATUS_MAP_CODES,
  fromPartnerStatus,
  isPartnerKind,
  normalizePartnerStatusMap,
  toPartnerStatus,
} from './partner-status-map';

/**
 * Hamkor status lug'ati (2026-12-03): tekshiruv, chiquvchi va kiruvchi
 * tarjima. Bo'sh lug'at = bugungi xatti-harakat (Beepost).
 */
describe('partner-status-map — kalitlar va tur', () => {
  it("lug'at kalitlari — webhookda haqiqatan ketadigan 11 ta kod", () => {
    expect([...PARTNER_STATUS_MAP_CODES]).toEqual([
      'received',
      'on the road',
      'waiting',
      'waiting_customer',
      'sold',
      'paid',
      'partly_paid',
      'cancelled',
      'cancelled (sent)',
      'returned_to_market',
      // 2026-12-09: tashqi yetkazib beruvchi «qaytdi» — webhook bo'lib ketadi.
      'closed',
    ]);
    // `new` / `created` webhook bo'lib ketmaydi.
    for (const code of ['new', 'created']) {
      expect(PARTNER_STATUS_MAP_CODES).not.toContain(code);
    }
    expect(PARTNER_STATUS_MAP_CATALOG.map((e) => e.key)).toContain(
      'on_the_road',
    );
    expect(PARTNER_STATUS_MAP_CATALOG.every((e) => e.meaning_uz)).toBe(true);
  });

  it('tur: faqat delivery_service | marketplace', () => {
    expect([...PARTNER_KINDS]).toEqual(['delivery_service', 'marketplace']);
    expect(isPartnerKind('marketplace')).toBe(true);
    expect(isPartnerKind('carrier')).toBe(false);
    expect(isPartnerKind(undefined)).toBe(false);
  });
});

describe('normalizePartnerStatusMap — admin tekshiruvi', () => {
  it("null / undefined / {} / faqat bo'sh qiymatlar → null (lug'at yo'q)", () => {
    for (const input of [null, undefined, {}, { sold: '' }, { sold: '  ' }]) {
      expect(normalizePartnerStatusMap(input)).toEqual({ ok: true, map: null });
    }
  });

  it("slug kalit kodga aylanadi, qiymat trim, son satrga, bo'sh qator tashlanadi", () => {
    expect(
      normalizePartnerStatusMap({
        on_the_road: ' 2 ',
        sold: 5,
        cancelled: '',
        'cancelled (sent)': 'CANCEL_SENT',
      }),
    ).toEqual({
      ok: true,
      map: { 'on the road': '2', sold: '5', 'cancelled (sent)': 'CANCEL_SENT' },
    });
  });

  it("noma'lum kalit → xato (ro'yxat bilan)", () => {
    const res = normalizePartnerStatusMap({ delivered: 'x' });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.message).toMatch(/noma'lum status «delivered»/);
    // webhookka ketmaydigan kodlar ham rad etiladi
    expect(normalizePartnerStatusMap({ new: '1' }).ok).toBe(false);
  });

  it('takroriy qiymat → xato (kiruvchi tarjima noaniq bo‘lardi)', () => {
    const res = normalizePartnerStatusMap({ sold: '5', paid: '5' });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.message).toMatch(/takrorlangan/);
  });

  it('kod va uning slug‘i birga → xato', () => {
    expect(
      normalizePartnerStatusMap({ 'on the road': 'a', on_the_road: 'b' }).ok,
    ).toBe(false);
  });

  it('qiymat 64 belgidan uzun / obyekt / massiv → xato', () => {
    expect(normalizePartnerStatusMap({ sold: 'x'.repeat(65) }).ok).toBe(false);
    expect(normalizePartnerStatusMap({ sold: 'x'.repeat(64) }).ok).toBe(true);
    expect(normalizePartnerStatusMap({ sold: { a: 1 } }).ok).toBe(false);
    expect(normalizePartnerStatusMap(['sold']).ok).toBe(false);
    expect(normalizePartnerStatusMap('sold').ok).toBe(false);
  });
});

describe('toPartnerStatus — chiquvchi', () => {
  const map = { sold: '5', cancelled: '7' };

  it('yozuv bor → ularning qiymati; yo‘q → null', () => {
    expect(toPartnerStatus(map, 'sold')).toBe('5');
    expect(toPartnerStatus(map, 'waiting')).toBeNull();
  });

  it("lug'atsiz (null / {} / buzuq jsonb) → null", () => {
    for (const empty of [null, undefined, {}, [], 'x']) {
      expect(toPartnerStatus(empty, 'sold')).toBeNull();
    }
  });
});

describe('fromPartnerStatus — kiruvchi', () => {
  const map = { sold: '5', cancelled: '7', 'on the road': 'ON_ROAD' };

  it('ma’lum qiymat → bizning status (son ham, trim ham)', () => {
    expect(fromPartnerStatus(map, '7')).toBe('cancelled');
    expect(fromPartnerStatus(map, 5)).toBe('sold');
    expect(fromPartnerStatus(map, ' ON_ROAD ')).toBe('on the road');
  });

  it("noma'lum qiymat O'ZGARMAYDI — keyingi tekshiruv bugungidek xato beradi", () => {
    expect(fromPartnerStatus(map, '99')).toBe('99');
    expect(fromPartnerStatus(map, 'sold')).toBe('sold');
    expect(fromPartnerStatus(map, null)).toBeNull();
  });

  it("lug'atsiz → kirish qiymati aynan qaytadi", () => {
    expect(fromPartnerStatus(null, 'sold')).toBe('sold');
    expect(fromPartnerStatus({}, '7')).toBe('7');
  });
});
