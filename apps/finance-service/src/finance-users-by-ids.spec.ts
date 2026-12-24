import { of, throwError } from 'rxjs';
import { FinanceServiceService } from './finance-service.service';

/**
 * (2026-12-24) Kassa tarixi (`limit=10000`, staging 2,6 s) har foydalanuvchiga
 * alohida `identity.user.find_by_id` (ichida yana region RPC) yuborardi.
 * Endi — `identity.user.find_by_ids`, 500 talik bo'laklarda.
 */
describe('FinanceServiceService.loadUsersByIds — bitta to`plamli so`rov', () => {
  const make = (send: jest.Mock) => {
    const self = Object.create(FinanceServiceService.prototype) as Record<
      string,
      unknown
    >;
    self.identityClient = { send };
    const load = (ids: string[]) =>
      (
        self as unknown as {
          loadUsersByIds(
            ids: string[],
          ): Promise<Map<string, Record<string, unknown> | null>>;
        }
      ).loadUsersByIds(ids);
    return { load };
  };

  const echo = jest.fn((_pattern: unknown, payload: { ids: string[] }) =>
    of({
      success: true,
      // 13 — o'chirilgan / topilmagan: identity qaytarmaydi.
      data: payload.ids
        .filter((id) => id !== '13')
        .map((id) => ({
          id,
          name: `U${id}`,
          role: 'courier',
          phone_number: '+998900000000',
          tariff: 99_000,
        })),
    }),
  );

  beforeEach(() => echo.mockClear());

  it('⭐ takrorlar bir marta, bitta so`rov; topilmagani null; faqat ommaviy maydonlar', async () => {
    const { load } = make(echo);

    const users = await load(['12', '13', '12', 'abc', '0', '14']);

    expect(echo).toHaveBeenCalledTimes(1);
    expect(echo.mock.calls[0][0]).toEqual({ cmd: 'identity.user.find_by_ids' });
    expect(echo.mock.calls[0][1]).toMatchObject({
      ids: ['12', '13', '0', '14'],
    });
    expect(users.get('12')).toEqual({
      id: '12',
      name: 'U12',
      role: 'courier',
      phone_number: '+998900000000',
    });
    expect(users.get('13')).toBeNull();
    expect(users.has('abc')).toBe(false);
  });

  it('1 200 foydalanuvchi — 500 talik uchta so`rov (identity chegarasi)', async () => {
    const { load } = make(echo);
    const ids = Array.from({ length: 1200 }, (_, index) => String(index + 1));

    const users = await load(ids);

    expect(echo.mock.calls.map(([, payload]) => payload.ids.length)).toEqual([
      500, 500, 200,
    ]);
    expect(users.get('1200')).toMatchObject({ name: 'U1200' });
  });

  it('identity xatosi — shu bo`lak null, qolgan bo`lak to`ldiriladi (fail-open)', async () => {
    // Birinchi bo'lak (1–500) doim yiqiladi, ikkinchisi (501–600) javob beradi.
    const flaky = jest.fn((pattern: unknown, payload: { ids: string[] }) =>
      payload.ids.includes('1')
        ? throwError(() => new Error('identity down'))
        : echo(pattern, payload),
    );
    const { load } = make(flaky);
    const ids = Array.from({ length: 600 }, (_, index) => String(index + 1));

    const users = await load(ids);

    expect(users.size).toBe(600);
    expect(users.get('1')).toBeNull();
    expect(users.get('500')).toBeNull();
    expect(users.get('501')).toMatchObject({ name: 'U501' });
  });
});
