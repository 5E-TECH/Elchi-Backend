import type { CityOrderCreateInput } from './city-order-input';

/** Elchi Tezkor (BE-02 PR-B) — spec'lar uchun to'g'ri buyurtma kirishi. */
export const CITY_TEST_MXIK = '06402001001000000';

export const validCityOrderInput = (
  patch: Partial<CityOrderCreateInput> = {},
): CityOrderCreateInput => ({
  pickup_point_id: '3',
  size_class: 'S',
  recipient: { name: ' Aziza ', phone: '90 123 45 67' },
  dropoff: { lat: 41.311081, lng: 69.240562, address: 'Chilonzor 9, 12-uy' },
  payment_method: 'cash',
  fee_payer: 'market',
  prohibited_confirmed: true,
  items: [
    {
      name: 'Krossovka',
      quantity: 2,
      unit_price: 150_000,
      mxik_code: CITY_TEST_MXIK,
    },
  ],
  ...patch,
});
