import { RpcException } from '@nestjs/microservices';
import {
  computeCityOrderMoney,
  cityCodCommissionBase,
  normalizeCityItems,
  normalizeCityOrderCreate,
  type CityOrderCreateInput,
} from './city-order-input';
import {
  CITY_TEST_MXIK as MXIK,
  validCityOrderInput,
} from './city-order-test-helpers';

/** Elchi Tezkor (BE-02 PR-B) — buyurtma kirishi va pul (COD, limitlar). */

const errorOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgan edi');
};

describe('normalizeCityOrderCreate', () => {
  it('⭐ to‘g‘ri kirish: telefon +998…, sukutlar, qator summasi', () => {
    const data = normalizeCityOrderCreate(validCityOrderInput());
    expect(data).toMatchObject({
      pickup_point_id: '3',
      service_level: 'standard',
      size_class: 'S',
      recipient: {
        name: 'Aziza',
        phone: '+998901234567',
        phone2: null,
        lang: 'uz',
      },
      dropoff: { geo_source: 'pin', address: 'Chilonzor 9, 12-uy' },
      on_fail: 'return_same_day',
      declared_value: null,
      quote_id: null,
    });
    expect(data.items[0]).toMatchObject({
      product_name: 'Krossovka',
      quantity: 2,
      unit_price: 150_000,
      line_total: 300_000,
      mxik_code: MXIK,
      is_discount_line: false,
    });
  });

  it.each([
    [{ prohibited_confirmed: false }, 'prohibited_confirmed'],
    [{ payment_method: 'card_qr' }, 'payment_method'],
    [{ fee_payer: 'elchi' }, 'fee_payer'],
    [{ size_class: 'XL' }, 'size_class'],
    [{ pickup_point_id: 'abc' }, 'pickup_point_id'],
    [{ recipient: { name: 'A', phone: '12345' } }, 'recipient.phone'],
    [{ recipient: { name: '', phone: '+998901234567' } }, 'recipient.name'],
    [{ dropoff: { lat: 95, lng: 69, address: 'x y z' } }, 'dropoff.lat'],
    [{ items: [] }, 'items'],
  ] as Array<[Partial<CityOrderCreateInput>, string]>)(
    'rad etiladi (400) — %#: %s',
    (patch, field) => {
      expect(
        errorOf(() => normalizeCityOrderCreate(validCityOrderInput(patch))),
      ).toMatchObject({ statusCode: 400, field });
    },
  );

  it('naqdda MXIK majburiy (chek); prepaid — ixtiyoriy', () => {
    const items = [{ name: 'Kitob', quantity: 1, unit_price: 50_000 }];
    expect(
      errorOf(() => normalizeCityOrderCreate(validCityOrderInput({ items }))),
    ).toMatchObject({ field: 'items[0].mxik_code' });
    expect(
      normalizeCityOrderCreate(
        validCityOrderInput({ items, payment_method: 'prepaid' }),
      ).items[0].mxik_code,
    ).toBeNull();
  });

  it('chegirma qatori ayiriladi; faqat chegirma yoki manfiy jami — 400', () => {
    const items = normalizeCityItems(
      [
        { name: 'Ko‘ylak', quantity: 1, unit_price: 100_000, mxik_code: MXIK },
        {
          name: 'Chegirma',
          quantity: 1,
          unit_price: 10_000,
          is_discount_line: true,
        },
      ],
      'cash',
    );
    expect(items.map((item) => item.line_total)).toEqual([100_000, -10_000]);
    expect(
      errorOf(() =>
        normalizeCityItems(
          [
            {
              name: 'Chegirma',
              quantity: 1,
              unit_price: 1,
              is_discount_line: true,
            },
          ],
          'cash',
        ),
      ),
    ).toMatchObject({ field: 'items' });
    expect(
      errorOf(() =>
        normalizeCityItems(
          [
            { name: 'A', quantity: 1, unit_price: 5, mxik_code: MXIK },
            { name: 'C', quantity: 1, unit_price: 10, is_discount_line: true },
          ],
          'cash',
        ),
      ),
    ).toMatchObject({ field: 'items' });
  });

  it('declared_value faqat prepaid’da saqlanadi', () => {
    expect(
      normalizeCityOrderCreate(validCityOrderInput({ declared_value: 70_000 }))
        .declared_value,
    ).toBeNull();
    expect(
      normalizeCityOrderCreate(
        validCityOrderInput({
          declared_value: 70_000,
          payment_method: 'prepaid',
        }),
      ).declared_value,
    ).toBe(70_000);
  });
});

describe('computeCityOrderMoney', () => {
  const items = normalizeCityOrderCreate(validCityOrderInput()).items;

  it('⭐ naqd: COD = tovar (+ oluvchi to‘lasa haq); e’lon qilingan = tovar', () => {
    expect(
      computeCityOrderMoney({
        items,
        paymentMethod: 'cash',
        feePayer: 'market',
        declaredValue: null,
        fee: 20_000,
      }),
    ).toEqual({
      goods_total: 300_000,
      cod_amount: 300_000,
      declared_value: 300_000,
    });
    expect(
      computeCityOrderMoney({
        items,
        paymentMethod: 'cash',
        feePayer: 'recipient',
        declaredValue: null,
        fee: 20_000,
      }).cod_amount,
    ).toBe(320_000);
  });

  it('prepaid: COD = 0 yoki faqat haq; e’lon qilingan — kiritilgan', () => {
    expect(
      computeCityOrderMoney({
        items,
        paymentMethod: 'prepaid',
        feePayer: 'recipient',
        declaredValue: 250_000,
        fee: 20_000,
      }),
    ).toEqual({
      goods_total: 300_000,
      cod_amount: 20_000,
      declared_value: 250_000,
    });
    expect(
      computeCityOrderMoney({
        items,
        paymentMethod: 'prepaid',
        feePayer: 'market',
        declaredValue: null,
        fee: 20_000,
      }).cod_amount,
    ).toBe(0);
  });

  it('⭐ COD > 5 000 000 — 409 COD_LIMIT_EXCEEDED; e’lon qilingan > 5 mln — 409', () => {
    const big = normalizeCityItems(
      [{ name: 'TV', quantity: 1, unit_price: 4_990_000, mxik_code: MXIK }],
      'cash',
    );
    expect(
      errorOf(() =>
        computeCityOrderMoney({
          items: big,
          paymentMethod: 'cash',
          feePayer: 'recipient',
          declaredValue: null,
          fee: 20_000,
        }),
      ),
    ).toMatchObject({
      statusCode: 409,
      code: 'COD_LIMIT_EXCEEDED',
      max: 5_000_000,
    });
    expect(
      errorOf(() =>
        computeCityOrderMoney({
          items: big,
          paymentMethod: 'prepaid',
          feePayer: 'market',
          declaredValue: 5_000_001,
          fee: 20_000,
        }),
      ),
    ).toMatchObject({ code: 'DECLARED_VALUE_LIMIT_EXCEEDED' });
  });

  it('COD komissiyasi asosi: naqdda tovar summasi, prepaid — 0', () => {
    expect(cityCodCommissionBase('cash', items)).toBe(300_000);
    expect(cityCodCommissionBase('prepaid', items)).toBe(0);
  });
});
