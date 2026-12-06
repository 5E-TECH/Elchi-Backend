import {
  buildCrmOrderDraft,
  draftToExternalOrder,
  type ElchiDistrict,
  parseCrmPrice,
  resolveCrmDistrict,
  suggestDistrict,
} from './crm-mapping';
import type { CrmDeal, StoredCrmConfig } from './crm.types';

const DISTRICTS: ElchiDistrict[] = [
  {
    id: '12',
    name: 'Chilonzor tumani',
    region_id: '1',
    region_name: 'Toshkent shahri',
    sato_code: '1726294',
  },
  {
    id: '45',
    name: 'Qibray tumani',
    region_id: '2',
    region_name: 'Toshkent viloyati',
    sato_code: '1727233',
  },
  {
    id: '70',
    name: 'Yangiobod',
    region_id: '2',
    region_name: 'Toshkent viloyati',
    sato_code: null,
  },
  {
    id: '71',
    name: 'Yangiobod',
    region_id: '3',
    region_name: 'Jizzax viloyati',
    sato_code: null,
  },
];

function deal(values: CrmDeal['values'], raw: CrmDeal['raw'] = {}): CrmDeal {
  return {
    id: '20431',
    name: 'Divan',
    pipeline_id: '7482913',
    stage_id: '61234502',
    price: null,
    contact_id: '9',
    values,
    raw: { ...values, ...raw },
    products: [{ name: 'Divan', quantity: 2, price: 125000 }],
    url: null,
  };
}

const CFG: StoredCrmConfig = {
  provider: 'amocrm',
  base_url: 'https://mebelsavdo.amocrm.ru',
  field_map: {
    address: 'lead.cf.1',
    district: 'lead.cf.2',
    region: 'lead.cf.3',
    items: 'products',
    comment: 'lead.cf.4',
  },
  district_value_map: { 'Qibray (vil.)': '45' },
};

describe('Bitim → buyurtma xaritasi', () => {
  it('summa: bo`shliq, tiyin, Bitrix24 pul maydoni, matn', () => {
    expect(parseCrmPrice(250000)).toBe(250000);
    expect(parseCrmPrice('250 000')).toBe(250000);
    expect(parseCrmPrice('250000.00')).toBe(250000);
    expect(parseCrmPrice('250000|UZS')).toBe(250000);
    expect(parseCrmPrice("1 250 000 so'm")).toBe(1250000);
    expect(parseCrmPrice('')).toBeNull();
    expect(Number.isNaN(parseCrmPrice('kelishiladi'))).toBe(true);
  });

  it('tuman: operator xaritasi → SOATO → aniq nom; raqamli ro`yxat id`si Elchi id deb o`qilmaydi', () => {
    const base = { region: null, districts: DISTRICTS };
    expect(
      resolveCrmDistrict({
        ...base,
        text: 'qibray (VIL.)',
        raw: '1002',
        valueMap: CFG.district_value_map,
      }).district?.id,
    ).toBe('45');
    expect(
      resolveCrmDistrict({
        ...base,
        text: null,
        raw: '1002',
        valueMap: { '1002': '12' },
      }).district?.id,
    ).toBe('12');
    expect(
      resolveCrmDistrict({ ...base, text: '1726294', raw: null, valueMap: {} })
        .via,
    ).toBe('sato');
    expect(
      resolveCrmDistrict({
        ...base,
        text: 'ЧИЛОНЗОР тумани',
        raw: null,
        valueMap: {},
      }).district?.id,
    ).toBe('12');
    // Rus shakli aniq mos emas — buyurtmada taxmin qilinmaydi (faqat tavsiya).
    expect(
      resolveCrmDistrict({
        ...base,
        text: 'Чиланзарский район',
        raw: null,
        valueMap: {},
      }).district,
    ).toBeNull();
    // "12" — CRM ro'yxat id'si, Elchi tumani EMAS.
    expect(
      resolveCrmDistrict({ ...base, text: null, raw: '12', valueMap: {} })
        .district,
    ).toBeNull();
  });

  it('bir xil nomli tuman: viloyat bilan ajratiladi, ajralmasa — noaniq', () => {
    expect(
      resolveCrmDistrict({
        text: 'Yangiobod',
        raw: null,
        region: 'Jizzax',
        valueMap: {},
        districts: DISTRICTS,
      }).district?.id,
    ).toBe('71');
    const amb = resolveCrmDistrict({
      text: 'Yangiobod',
      raw: null,
      region: null,
      valueMap: {},
      districts: DISTRICTS,
    });
    expect(amb.district).toBeNull();
    expect(amb.ambiguous).toBe(true);
  });

  it('tavsiya: aniq yoki taxminiy (faqat moslash oynasi uchun)', () => {
    expect(suggestDistrict('Chilonzor', DISTRICTS)).toMatchObject({
      match: 'exact',
    });
    expect(suggestDistrict('Qibrai', DISTRICTS)).toMatchObject({
      match: 'fuzzy',
      district: { id: '45' },
    });
    expect(suggestDistrict('Чиланзарский район', DISTRICTS)).toMatchObject({
      match: 'fuzzy',
      district: { id: '12' },
    });
    expect(suggestDistrict('Marsdagi tuman', DISTRICTS).district).toBeNull();
  });

  it('to`liq bitim → buyurtma (mahsulotlar, telefon normallashtirilgan)', () => {
    const result = buildCrmOrderDraft(
      deal({
        'contact.name': 'Dilnoza Karimova',
        'contact.PHONE': '90 123 45 67',
        'lead.price': 250000,
        'lead.cf.1': 'Chilonzor 7-kvartal',
        'lead.cf.2': 'Chilonzor',
        'lead.cf.4': 'Kechqurun',
      }),
      CFG,
      DISTRICTS,
    );
    expect(result.reason).toBeNull();
    expect(result.missing).toEqual([]);
    expect(draftToExternalOrder('20431', result.draft)).toEqual({
      id: '20431',
      full_name: 'Dilnoza Karimova',
      phone: '+998901234567',
      address: 'Chilonzor 7-kvartal',
      district: '12',
      total_price: 250000,
      comment: 'Kechqurun',
      items: [{ name: 'Divan', quantity: 2 }],
    });
  });

  it.each([
    [{ 'contact.PHONE': null }, 'phone_missing'],
    [{ 'contact.PHONE': '123' }, 'phone_invalid'],
    [{ 'lead.cf.2': null }, 'district_missing'],
    [{ 'lead.cf.2': 'Marsdagi tuman' }, 'district_unresolved'],
    [{ 'lead.price': null }, 'price_missing'],
    [{ 'lead.price': 0 }, 'price_invalid'],
  ])('to`siq: %j → %s', (patch, reason) => {
    const values = {
      'contact.name': 'A',
      'contact.PHONE': '+998901234567',
      'lead.price': 100000,
      'lead.cf.2': 'Chilonzor',
      ...patch,
    };
    const result = buildCrmOrderDraft(deal(values), CFG, DISTRICTS);
    expect(result.reason).toBe(reason);
    if (reason === 'district_unresolved') {
      expect(result.detail).toBe("Tuman «Marsdagi tuman» Elchi'da moslanmagan");
      expect(result.meta).toMatchObject({
        district_value: 'Marsdagi tuman',
        field_ref: 'lead.cf.2',
      });
    }
    if (reason === 'price_invalid') expect(result.detail).toBe('Summa 0');
  });
});
