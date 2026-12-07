import type { RawOrderExtraction } from '@app/common';
import { restoreOriginalScript, restoreValue } from './restore-script';

/**
 * Asl yozuv (ega 2026-12-07): kirillcha yozilgan buyurtma kirillda, lotincha
 * yozilgani lotinda — bitta xabardagi har buyurtma o'z yozuvida.
 */
const order = (patch: Partial<RawOrderExtraction>): RawOrderExtraction => ({
  customer_name: null,
  phone_number: null,
  extra_number: null,
  region_name: null,
  district_name: null,
  address: null,
  full_address: null,
  items: [],
  total_price: null,
  comment: null,
  where_deliver: null,
  is_replacement: false,
  operator: null,
  warnings: [],
  ...patch,
});

const TEXT = [
  '1) Феруза 901112233 Қўқон, Навоий кўчаси 15, чангютгич 1 та 1,5 млн',
  "2) Ali Valiyev 901234567 Andijon Asaka, Temiryo'l ko'chasi 12, atir 2 ta 300 ming",
  '3) Шоҳруҳ Каримов 907654321 Самарқанд Ургут, чойнак 1 та 180 минг, кечқурун қўнғироқ қилинг',
  '4) Dilnoza 935551122 Namangan, blender 1 ta 320k, eshikkacha',
].join('\n');

describe('restoreOriginalScript — har buyurtma o‘z alifbosida', () => {
  it('⭐ 4 ta buyurtma: 2 kirill, 2 lotin — model kirillchasini lotinga o‘girgan bo‘lsa ham asliga qaytadi', () => {
    // Model javobi: 1- va 3-buyurtma lotinga o'girilgan, viloyat/tuman — rasmiy lotin.
    const orders = [
      order({
        customer_name: 'Feruza',
        region_name: "Farg'ona",
        district_name: "Qo'qon",
        address: "Navoiy ko'chasi 15",
        items: [{ name: 'changyutgich', quantity: 1 }],
      }),
      order({
        customer_name: 'Ali Valiyev',
        region_name: 'Andijon',
        district_name: 'Asaka',
        address: "Temiryo'l ko'chasi 12",
        items: [{ name: 'atir', quantity: 2 }],
      }),
      order({
        customer_name: 'Shohruh Karimov',
        region_name: 'Samarqand',
        district_name: 'Urgut',
        items: [{ name: 'choynak', quantity: 1 }],
        comment: "kechqurun qo'ng'iroq qiling",
      }),
      order({
        customer_name: 'Dilnoza',
        region_name: 'Namangan',
        items: [{ name: 'blender', quantity: 1 }],
      }),
    ];
    const restored = restoreOriginalScript(TEXT, orders);
    // 1-buyurtma: ism, manzil, mahsulot; 3-buyurtma: ism, mahsulot, izoh.
    expect(restored).toBe(6);
    expect(orders[0]).toMatchObject({
      customer_name: 'Феруза',
      address: 'Навоий кўчаси 15',
      items: [{ name: 'чангютгич', quantity: 1 }],
      // Joy nomlari — rasmiy lotin (tizim qidiradi), tegilmaydi.
      region_name: "Farg'ona",
      district_name: "Qo'qon",
    });
    expect(orders[1]).toMatchObject({
      customer_name: 'Ali Valiyev',
      address: "Temiryo'l ko'chasi 12",
      items: [{ name: 'atir', quantity: 2 }],
    });
    expect(orders[2]).toMatchObject({
      customer_name: 'Шоҳруҳ Каримов',
      items: [{ name: 'чойнак', quantity: 1 }],
      comment: 'кечқурун қўнғироқ қилинг',
      district_name: 'Urgut',
    });
    expect(orders[3]).toMatchObject({
      customer_name: 'Dilnoza',
      items: [{ name: 'blender', quantity: 1 }],
    });
  });

  it('model to‘g‘ri yozgan bo‘lsa — hech narsa o‘zgarmaydi', () => {
    const orders = [
      order({
        customer_name: 'Феруза',
        items: [{ name: 'чангютгич', quantity: 1 }],
      }),
      order({ customer_name: 'Ali Valiyev' }),
    ];
    expect(restoreOriginalScript(TEXT, orders)).toBe(0);
    expect(orders[0].customer_name).toBe('Феруза');
  });

  it('alifbo bir xil — model qiymati qoladi (bosh harf tuzatilgan)', () => {
    expect(restoreValue('dilnoza opa 901234567', 'Dilnoza')).toBe('Dilnoza');
    expect(restoreValue('феруза 901234567', 'Феруза')).toBe('Феруза');
  });

  it('lotincha matn, model kirillga o‘girgan — lotinga qaytadi', () => {
    expect(restoreValue('Sardor Aliyev 901234567 Urgut', 'Сардор Алиев')).toBe(
      'Sardor Aliyev',
    );
  });

  it('tinish belgilari bilan manzil — asl bo‘lak butunligicha', () => {
    const text = 'Феруза, Коканд, ул. Навои 15, ориентир: 3-школа, пылесос';
    expect(restoreValue(text, 'ul. Navoi 15, orientir: 3-shkola')).toBe(
      'ул. Навои 15, ориентир: 3-школа',
    );
  });

  it('tarjima (boshqa so‘z) — tiklanmaydi; matnda yo‘q qiymat — o‘zgarmaydi', () => {
    expect(restoreValue('пылесос 1 шт', 'changyutgich')).toBe('changyutgich');
    expect(restoreValue('Феруза 901234567', 'Mohira')).toBe('Mohira');
    expect(restoreValue('Феруза', null)).toBeNull();
  });
});
